import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { ApprovalRequest, InvitationCreated, PullRequestImpactCheck } from '@aicos/contracts';
import { createDb, withRunTx } from '@aicos/database';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import { requestPullRequestMerge } from '../../apps/worker/src/approvals.js';
import { createTestDatabase, asRuntime, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * ADR-0075.
 * 1. One server-authoritative pull_request.merge target: an agent's run-bound request (worker,
 *    aicos_worker under its run) and a person's request (API) are built by the same builder,
 *    bind the same contract evidence, and a request that could never be approved is refused
 *    before anything is enqueued. The executor compares the destination branch GitHub reports
 *    (also for an already-merged pull request) and never calls merge on a refusal.
 * 2. Revoking an outstanding approval: owners and admins, reasoned, If-Match, audited, serialized
 *    with execution on the request lock.
 *
 * GitHub is a local stand-in for its REST API (contents, pulls, merge) that records every call;
 * everything else is real: PostgreSQL with RLS, Keycloak tokens, the worker role.
 */
let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let rustOwner: ApiClient;
let rustAdmin: ApiClient;
let rustMember: ApiClient;
let alice: ApiClient; // owner (requests, starts the run)
let carol: ApiClient; // admin (approves)
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const SPEC = 'specs/orders.json';

interface FakePr {
  head: string;
  base: string;
  state: 'open' | 'merged';
  /** Milliseconds the merge call is held before it answers (an execution in flight). */
  mergeDelay?: number;
}
const github = {
  server: undefined as Server | undefined,
  url: '',
  files: new Map<string, string>(),
  prs: new Map<number, FakePr>(),
  merges: [] as number[],
  /** Every pull request call (GET or merge PUT), by number. */
  calls: [] as number[],
};
const callsFor = (n: number) => github.calls.filter((x) => x === n).length;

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
      github.calls.push(n);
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
        const answer = () => {
          cur.state = 'merged';
          github.merges.push(n);
          reply(200, { sha: sha('c'), merged: true, message: 'merged' });
        };
        if (cur.mergeDelay) setTimeout(answer, cur.mergeDelay);
        else answer();
        return;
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
  const tenant = await createTenant(alice, 'merge-target-revoke');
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
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'merge-target-revoke-other');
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
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  rustOwner = client(native.publicUrl, 'alice@alpha.test');
  rustAdmin = client(native.publicUrl, 'carol@alpha.test');
  rustMember = client(native.publicUrl, 'dave@alpha.test');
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
  ids.agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'merge-agent','Merger','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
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
  // The repository requires contract evidence for merge (ADR-0063).
  await alice
    .put(
      `/v1/repositories/${ids.repo}/merge-policy`,
      { requireContractEvidence: true },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

/** An open pull request of acme/orders at `head` into main (tracked and mirrored on GitHub). */
const openPr = async (n: number, head: string) => {
  github.prs.set(n, { head, base: 'main', state: 'open' });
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
/** A pull request with a fresh, clean impact check at `head`. */
const checkedPr = async (n: number, head: string) => {
  const id = await openPr(n, head);
  github.files.set(`${head}:${SPEC}`, JSON.stringify(ordersV1()));
  const c = PullRequestImpactCheck.parse(
    (
      await alice
        .post(`/v1/pull-requests/${id}/impact-checks`, { expectedHeadSha: head }, h)
        .expect(201)
    ).body,
  );
  expect(c).toMatchObject({ status: 'complete', compatibility: 'compatible' });
  return { id, checkId: c.id };
};
const ask = (prId: string, as: ApiClient = alice) =>
  as
    .at(native.publicUrl)
    .post(
      `/v1/companies/${p.company}/approval-requests`,
      { action: 'pull_request.merge', target: { pullRequestId: prId }, reason: 'Reviewed.' },
      h,
    );
const get = async (id: string, as: ApiClient = alice) =>
  ApprovalRequest.parse((await as.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const approve = async (id: string) =>
  carol
    .at(native.publicUrl)
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'ok' },
      ifm((await get(id)).version),
    )
    .expect(200);
const execute = async (id: string, version?: number) =>
  alice
    .at(native.publicUrl)
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm(version ?? (await get(id)).version));
const executeExpect = async (id: string, status: number) => {
  const r = await execute(id);
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  return r;
};
const revoke = (
  id: string,
  version: number,
  as: ApiClient = rustOwner,
  reason = 'Found a problem.',
) => as.post(`/v1/approval-requests/${id}/revoke`, { reason }, ifm(version));

/** Runs the worker's merge tool as the run (aicos_worker), as the agent would. */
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

describe('one merge target for people and agents (ADR-0075)', () => {
  it('the worker builds the same target, evidence included, as the API', async () => {
    const pr = await checkedPr(1, sha('1'));
    const human = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    expect(human.target.contractEvidence).toMatchObject({ checkId: pr.checkId });
    // The same target digest: the agent's request collides with the open one.
    await expect(agentAsks(1)).rejects.toThrow(/already open/);
    // Withdrawn, the agent raises exactly the same target.
    await revoke(human.id, human.version).expect(200);
    const out = await agentAsks(1);
    const rows = await requestsFor(pr.id);
    expect(rows).toHaveLength(2);
    const agent = rows[1]!;
    expect((out.data as { approvalRequestId: string }).approvalRequestId).toBe(agent.id);
    expect(agent.target).toEqual(human.target);
    expect(agent.target_digest).toBe(human.targetDigest);

    // Actionable: separation of duties holds (alice started the run), carol approves, and the
    // merge executes with its bound evidence re-checked.
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/approval-requests/${agent.id}/decisions`,
        { decision: 'approve', reason: 'mine' },
        ifm((await get(agent.id)).version),
      )
      .expect(403);
    await approve(agent.id);
    const done = ApprovalRequest.parse((await executeExpect(agent.id, 200)).body);
    expect(done.status).toBe('executed');
    expect(github.merges).toEqual([1]);
  });

  it('the worker refuses, with the reason, a request people could never approve', async () => {
    // No impact check yet.
    const prId = await openPr(2, sha('2'));
    await expect(agentAsks(2)).rejects.toThrow(/^contract_evidence_required: .*impact check/);
    // A stale one (force-pushed after the check).
    github.files.set(`${sha('2')}:${SPEC}`, JSON.stringify(ordersV1()));
    await alice
      .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: sha('2') }, h)
      .expect(201);
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [prId, sha('3')]);
    await expect(agentAsks(2)).rejects.toThrow(/^contract_evidence_stale: .*head changed/);
    // The API refuses the same way.
    expect((await ask(prId).expect(409)).body.code).toBe('contract_evidence_stale');
    // Nothing was enqueued, nothing reached GitHub's pull request API.
    expect(await requestsFor(prId)).toHaveLength(0);
    expect(callsFor(2)).toBe(0);
  });

  it('the worker reads merge evidence only for its own run (no other task, no other tenant)', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 1 });
    try {
      const seen = await withRunTx(wdb, { tenantId: p.tenant, runId: ids.run! }, async (trx) => ({
        checks: (await trx.selectFrom('pull_request_impact_checks').select('id').execute()).length,
        policies: (
          await trx.selectFrom('repository_merge_policies').select('repository_id').execute()
        ).length,
      }));
      expect(seen.checks).toBeGreaterThan(0);
      expect(seen.policies).toBe(1);
      // Another tenant's context sees nothing of this tenant.
      const other = await withRunTx(
        wdb,
        { tenantId: randomUUID(), runId: ids.run! },
        async (trx) => ({
          checks: (await trx.selectFrom('pull_request_impact_checks').select('id').execute())
            .length,
          edges: (await trx.selectFrom('dependency_edges').select('id').execute()).length,
        }),
      );
      expect(other).toEqual({ checks: 0, edges: 0 });
    } finally {
      await wdb.destroy();
    }
  });

  it('a same-head retarget refuses the execution without a merge call and records the branch', async () => {
    const pr = await checkedPr(4, sha('4'));
    const req = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    await approve(req.id);
    github.prs.get(4)!.base = 'release';
    const before = github.merges.length;
    const x = await executeExpect(req.id, 409);
    expect(x.body.detail).toContain('now targets release, not the approved main');
    const after = await get(req.id);
    expect(after.status).toBe('failed');
    expect(after.execution?.error).toContain('release');
    expect(github.merges.length).toBe(before);
    const tracked = await db.su.query<{ base_branch: string }>(
      `SELECT base_branch FROM pull_requests WHERE id = $1`,
      [pr.id],
    );
    expect(tracked.rows[0]!.base_branch).toBe('release');
  });

  it('already merged at the approved head: recorded only if merged into the approved branch', async () => {
    // Merged elsewhere (e.g. retargeted, then merged on GitHub): failed, no merge call.
    const a = await checkedPr(5, sha('5'));
    const ra = ApprovalRequest.parse((await ask(a.id).expect(201)).body);
    await approve(ra.id);
    Object.assign(github.prs.get(5)!, { state: 'merged', base: 'release' });
    const xa = await executeExpect(ra.id, 409);
    expect(xa.body.detail).toContain('was merged into release, not the approved main');
    expect(github.merges).not.toContain(5);
    // Merged into the approved branch (a lost response): executed, no second merge.
    const b = await checkedPr(6, sha('6'));
    const rb = ApprovalRequest.parse((await ask(b.id).expect(201)).body);
    await approve(rb.id);
    github.prs.get(6)!.state = 'merged';
    const done = ApprovalRequest.parse((await executeExpect(rb.id, 200)).body);
    expect(done.execution?.result).toMatchObject({ alreadyMerged: true });
    expect(github.merges).not.toContain(6);
  });
});

describe('revoking an outstanding approval (ADR-0075)', () => {
  it('is reasoned, version-checked, owner/admin only and tenant-scoped', async () => {
    const pr = await checkedPr(10, sha('a'));
    const req = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    expect(req.canRevoke).toBe(true);
    expect(req.revocation).toBeNull();
    expect((await get(req.id, dave)).canRevoke).toBe(false);
    // Wrong role, other tenant, no If-Match, stale version, missing or blank reason, extra field.
    expect((await revoke(req.id, req.version, rustMember).expect(403)).body.code).toBe('forbidden');
    await bob
      .post(
        `/v1/approval-requests/${req.id}/revoke`,
        { reason: 'x' },
        { ...bh, 'If-Match': `"${req.version}"` },
      )
      .expect(404);
    await alice.post(`/v1/approval-requests/${req.id}/revoke`, { reason: 'x' }, h).expect(428);
    expect((await revoke(req.id, req.version + 1).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    await revoke(req.id, req.version, alice, '   ').expect(400);
    await alice
      .post(
        `/v1/approval-requests/${req.id}/revoke`,
        { reason: 'x', force: true },
        ifm(req.version),
      )
      .expect(400);
    await alice
      .post(`/v1/approval-requests/${randomUUID()}/revoke`, { reason: 'x' }, ifm(1))
      .expect(404);
    expect((await get(req.id)).status).toBe('pending');

    // An admin revokes the pending request: recorded with actor, reason and outcome.
    const r = await revoke(req.id, req.version, rustAdmin, 'Wrong branch strategy.').expect(200);
    const revoked = ApprovalRequest.parse(r.body);
    expect(r.headers.etag).toBe(`"${revoked.version}"`);
    expect(revoked).toMatchObject({
      status: 'revoked',
      canRevoke: false,
      canDecide: false,
      canExecute: false,
      revocation: { by: ids.carol, reason: 'Wrong branch strategy.' },
    });
    const audit = await db.su.query<{ actor_id: string; event_metadata: Record<string, unknown> }>(
      `SELECT actor_id, event_metadata FROM audit_events WHERE action = 'approval_request.revoked' AND resource_id = $1`,
      [req.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({
      actor_id: ids.carol,
      event_metadata: { previousStatus: 'pending', reason: 'Wrong branch strategy.' },
    });
    const outbox = await db.su.query(
      `SELECT 1 FROM outbox_events WHERE event_type = 'ApprovalRevoked' AND aggregate_id = $1`,
      [req.id],
    );
    expect(outbox.rowCount).toBe(1);
    // Closed: no decision, no execution, no second revocation (the detail names the state).
    await carol
      .at(native.publicUrl)
      .post(
        `/v1/approval-requests/${req.id}/decisions`,
        { decision: 'approve', reason: 'ok' },
        ifm(revoked.version),
      )
      .expect(409);
    const again = await revoke(req.id, revoked.version).expect(409);
    expect(again.body.detail).toContain('already revoked');
    expect(callsFor(10)).toBe(0);
  });

  it('the database admits a revocation only by an active owner or admin, as themselves', async () => {
    const pr = await checkedPr(11, sha('b'));
    const req = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    const attempt = (userId: string, by: string) =>
      asRuntime(db.runtimeUrl, { userId, tenantId: p.tenant }, (c) =>
        c.query(
          `UPDATE approval_requests SET status = 'revoked', revoked_by = $2, revoked_at = now(), revoke_reason = 'x' WHERE id = $1`,
          [req.id, by],
        ),
      );
    await expect(attempt(ids.dave!, ids.dave!)).rejects.toMatchObject({ code: '42501' });
    await expect(attempt(ids.alice!, ids.carol!)).rejects.toMatchObject({ code: '42501' });
    // Without the who/why, a revoked status is refused by the check constraint.
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: p.tenant }, (c) =>
        c.query(`UPDATE approval_requests SET status = 'revoked' WHERE id = $1`, [req.id]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    expect((await attempt(ids.alice!, ids.alice!)).rowCount).toBe(1); // rolled back
    expect((await get(req.id)).status).toBe('pending');
  });

  it('revocation winning the race: the execution makes zero provider calls', async () => {
    const pr = await checkedPr(12, sha('c'));
    const req = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    await approve(req.id);
    const approved = await get(req.id);
    expect(approved).toMatchObject({ status: 'approved', canRevoke: true, canExecute: true });
    // Something holds the request lock; the revocation queues behind it.
    const holder = new pg.Client({ connectionString: db.superUrl });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM approval_requests WHERE id = $1 FOR UPDATE', [req.id]);
      // Sent now (a supertest request starts when it is awaited or then'd).
      const revoking = revoke(req.id, approved.version, rustOwner, 'CI found a regression.').then(
        (r) => r,
      );
      await new Promise((r) => setTimeout(r, 400));
      await holder.query('COMMIT');
      const [rv, ex] = await Promise.all([revoking, execute(req.id, approved.version)]);
      expect(rv.status).toBe(200);
      expect(ApprovalRequest.parse(rv.body).status).toBe('revoked');
      // The execution found the lock taken (409) or the request revoked and re-versioned (412).
      expect([409, 412]).toContain(ex.status);
    } finally {
      await holder.end();
    }
    const after = await executeExpect(req.id, 409);
    expect(after.body.detail).toContain('revoked');
    expect(callsFor(12)).toBe(0);
    expect(github.merges).not.toContain(12);
    expect((await get(req.id)).execution).toBeNull();
  });

  it('execution winning the race: the revocation reports the actual terminal state', async () => {
    const pr = await checkedPr(13, sha('d'));
    const req = ApprovalRequest.parse((await ask(pr.id).expect(201)).body);
    await approve(req.id);
    const approved = await get(req.id);
    github.prs.get(13)!.mergeDelay = 1500;
    const executing = execute(req.id, approved.version);
    // Wait until the merge call is in flight (the execution holds the lock).
    for (let i = 0; i < 50 && callsFor(13) < 2; i++) await new Promise((r) => setTimeout(r, 50));
    expect(callsFor(13)).toBe(2); // GET, then the merge PUT
    const rv = await revoke(req.id, approved.version, rustAdmin, 'Too late?');
    const ex = await executing;
    expect(ex.status, JSON.stringify(ex.body)).toBe(200);
    const done = ApprovalRequest.parse(ex.body);
    expect(done.status).toBe('executed');
    expect(rv.status).toBe(409);
    expect(rv.body.code).toBe('conflict');
    expect(rv.body.detail).toContain('already executed');
    expect(rv.headers.etag).toBe(`"${done.version}"`);
    expect(github.merges.filter((n) => n === 13)).toHaveLength(1);
    const refused = await db.su.query<{
      actor_id: string;
      event_metadata: Record<string, unknown>;
    }>(
      `SELECT actor_id, event_metadata FROM audit_events WHERE action = 'approval_request.revoke_refused' AND resource_id = $1`,
      [req.id],
    );
    expect(refused.rows).toEqual([
      { actor_id: ids.carol, event_metadata: { status: 'executed', reason: 'Too late?' } },
    ]);
    expect((await get(req.id)).revocation).toBeNull();
  });
});
