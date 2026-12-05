import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ApprovalList,
  ApprovalPolicyList,
  ApprovalRequest,
  ApprovalRequestList,
  InvitationCreated,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * ORG-005, OPS-003, NFR-002: approval policies (defaults on read, versioned updates), gated
 * pull-request merges with separation of duties, distinct approvers, expiry, re-approval after a
 * policy change, live-target re-checks before the effect, exactly-once execution, the approval
 * center, tenant isolation, and the agent tool that asks but never merges.
 *
 * GitHub is a local stand-in for its REST API; the real adapter (GitHubRepositoryService) talks
 * HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens, Temporal, the worker.
 */
let db: TestDatabase;
let api: RustTestApi;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let worker: TestWorker;
let model: ScriptedModel;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let bp: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const prIds: Record<number, string> = {};
const taskQueue = `approvals-${randomUUID()}`;
const sha = (c: string) => c.repeat(40);
const MERGE_SHA = sha('c');

/** GitHub stand-in: pull requests of acme/orders by number, and the merge endpoint. */
const github = {
  server: undefined as Server | undefined,
  url: '',
  prs: new Map<number, { head: string; state: 'open' | 'closed' | 'merged' }>(),
  merges: [] as { number: number; sha: string }[],
  mergeStatus: new Map<number, number>(),
  /** Milliseconds the merge endpoint waits before answering (to overlap concurrent calls). */
  mergeDelay: new Map<number, number>(),
};
function ghPr(n: number) {
  const pr = github.prs.get(n)!;
  return {
    number: n,
    html_url: `https://github.com/acme/orders/pull/${n}`,
    state: pr.state === 'open' ? 'open' : 'closed',
    merged_at: pr.state === 'merged' ? new Date().toISOString() : null,
    head: { ref: `feature-${n}`, sha: pr.head },
    base: { ref: 'main' },
  };
}

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const get = async (id: string, as: ApiClient = alice) => {
  const rust =
    as === alice
      ? rustAlice
      : client(native.publicUrl, as === carol ? 'carol@alpha.test' : 'dave@alpha.test');
  const path = `/v1/approval-requests/${id}`;
  const [reference, result] = await Promise.all(
    [as, rust].map((who) => who.get(path, h).expect(200)),
  );
  expect(result.text).toBe(reference.text);
  expect(result.headers.etag).toBe(reference.headers.etag);
  return ApprovalRequest.parse(result.body);
};
const ask = async (as: ApiClient, n: number, extra: Record<string, unknown> = {}) => {
  const r = await as.at(native.publicUrl).post(
    `/v1/companies/${p.company}/approval-requests`,
    {
      action: 'pull_request.merge',
      target: { pullRequestId: prIds[n] },
      reason: `PR #${n} is reviewed and green`,
      ...extra,
    },
    h,
  );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  return ApprovalRequest.parse(r.body);
};
const decide = async (as: ApiClient, id: string, decision: 'approve' | 'reject', status = 200) => {
  const cur = await get(id);
  const r = await as
    .at(native.publicUrl)
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision, reason: `${decision}d` },
      ifm(cur.version),
    )
    .expect(status);
  return r;
};
const execute = async (as: ApiClient, id: string, status = 200) => {
  const cur = await get(id);
  return as
    .at(native.publicUrl)
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm(cur.version))
    .expect(status);
};
/** Arrange: an open pull request a run opened for the task (superuser), mirrored on GitHub. */
const openPr = async (n: number) => {
  github.prs.set(n, { head: sha(String(n % 10)), state: 'open' });
  prIds[n] = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'main',$10,'open',now()) RETURNING id`,
      [
        p.tenant,
        p.company,
        ids.repo,
        ids.task,
        ids.priorRun,
        n,
        `https://github.com/acme/orders/pull/${n}`,
        `feature-${n}`,
        sha(String(n % 10)),
        sha('f'),
      ],
    )
  ).rows[0]!.id;
};

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!;
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const pr = /^\/repos\/acme\/orders\/pulls\/(\d+)(\/merge)?$/.exec(path);
      const n = Number(pr?.[1]);
      if (!pr || !github.prs.has(n)) return reply(404, { message: 'Not Found' });
      if (req.method === 'GET' && !pr[2]) return reply(200, ghPr(n));
      if (req.method === 'PUT' && pr[2]) {
        const body = JSON.parse(raw) as { sha: string };
        github.merges.push({ number: n, sha: body.sha });
        const forced = github.mergeStatus.get(n);
        if (forced) return reply(forced, { message: `Refused (${forced}) token test-only-token` });
        const cur = github.prs.get(n)!;
        if (body.sha !== cur.head)
          return reply(409, {
            message: 'Head branch was modified. Review and try the merge again.',
          });
        cur.state = 'merged';
        const delay = github.mergeDelay.get(n) ?? 0;
        if (delay)
          return void setTimeout(
            () =>
              reply(200, {
                sha: MERGE_SHA,
                merged: true,
                message: 'Pull Request successfully merged',
              }),
            delay,
          );
        return reply(200, {
          sha: MERGE_SHA,
          merged: true,
          message: 'Pull Request successfully merged',
        });
      }
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  db = await createTestDatabase();
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  api = await startRustApi(db, {
    taskQueue,
    env: transport.env,
  });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'approvals-tenant');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = await me(alice);
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'approvals-other');
  bp = await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // A GitHub connection (tenant-namespaced secret) and a verified repository bound to it.
  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  await api.restart();
  native = await startNative(db.runtimeUrl, transport.env);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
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
        { title: 'Ship export', repositoryId: ids.repo },
        h,
      )
      .expect(201)
  ).body.id;
  // Arrange: an earlier, finished run of the task opened the pull requests (superuser).
  ids.priorAgent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'prior-agent','Prior','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;
  ids.priorRun = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, ids.priorAgent, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    )
  ).rows[0]!.id;
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]) await openPr(n);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await new Promise((r) => github.server?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

describe('approval policies (ORG-005)', () => {
  it('returns the conservative default without writing it, and versions updates', async () => {
    const policyList = `/v1/companies/${p.company}/approval-policies`;
    const [reference, result] = await Promise.all(
      [carol, client(native.publicUrl, 'carol@alpha.test')].map((user) =>
        user.get(policyList, h).expect(200),
      ),
    );
    expect(result.text).toBe(reference.text);
    expect(result.headers.etag).toBe(reference.headers.etag);
    const list = ApprovalPolicyList.parse(result.body);
    expect(list.items).toEqual(
      [
        'pull_request.merge',
        'http.write',
        'mcp.call',
        'data.export',
        'deployment.promote',
        'architecture.reuse',
        'contract.retire_exception',
        'change.implement',
      ].map((action) => ({
        action,
        requiredApprovals: 1,
        approverRole: 'admin',
        expiresAfterHours: 72,
        version: 0,
        isDefault: true,
        updatedAt: null,
        // Off by default (ADR-0050).
        allowSoleApprover: false,
        // Only production promotion is gated by default (ADR-0038).
        ...(action === 'deployment.promote' ? { gatedEnvironments: ['production'] } : {}),
      })),
    );
    const rows = await db.su.query(`SELECT 1 FROM approval_policies`);
    expect(rows.rowCount).toBe(0);
    const path = `/v1/companies/${p.company}/approval-policies/pull_request.merge`;
    const body = { requiredApprovals: 2, approverRole: 'admin', expiresAfterHours: 24 };
    await dave.put(path, body, ifm(0)).expect(403);
    await alice.put(path, body, h).expect(428);
    await alice.put(path, body, ifm(1)).expect(412);
    await alice
      .put(`/v1/companies/${p.company}/approval-policies/deploy.promote`, body, ifm(0))
      .expect(400);
    await alice.put(path, { ...body, requiredApprovals: 4 }, ifm(0)).expect(400);
    for (const bad of [
      {},
      { ...body, extra: true },
      { ...body, allowSoleApprover: null },
      { ...body, gatedEnvironments: [] },
      { ...body, gatedEnvironments: ['staging', 'staging'] },
      { ...body, gatedEnvironments: [null, 'x', 'x', 'x'] },
      { ...body, gatedEnvironments: ['production'] },
    ]) {
      const [a, b] = await Promise.all(
        [alice, rustAlice].map((user) => user.put(path, bad, ifm(0)).expect(400)),
      );
      expect(b.body.detail).toBe(a.body.detail);
      expect(b.body.errors).toEqual(a.body.errors);
    }
    await bob
      .put(`/v1/companies/${p.company}/approval-policies/pull_request.merge`, body, {
        ...bh,
        'If-Match': '"0"',
      })
      .expect(404);
    // Restore nothing yet: the default stays until the two-approver test sets it.
    expect((await db.su.query(`SELECT 1 FROM approval_policies`)).rowCount).toBe(0);
  });
});

describe('gated pull request merge', () => {
  it('validates requests and binds them to the exact observed head', async () => {
    const base = `/v1/companies/${p.company}/approval-requests`;
    const good = {
      action: 'pull_request.merge',
      target: { pullRequestId: prIds[1] },
      reason: 'ready',
    };
    await dave
      .at(native.publicUrl)
      .post(base, { ...good, action: 'data.export' }, h)
      .expect(400);
    const bad = await dave
      .at(native.publicUrl)
      .post(base, { ...good, target: { pullRequestId: prIds[1], extra: 1 } }, h)
      .expect(400);
    expect(bad.body.errors[0].path).toMatch(/^target/);
    await dave
      .at(native.publicUrl)
      .post(base, { ...good, target: { pullRequestId: prIds[1], headSha: sha('e') } }, h)
      .expect(409);
    await dave
      .at(native.publicUrl)
      .post(base, { ...good, evidenceIds: [randomUUID()] }, h)
      .expect(404);
    await dave
      .at(native.publicUrl)
      .post(base, { ...good, target: { pullRequestId: randomUUID() } }, h)
      .expect(404);
    const key = { ...h, 'Idempotency-Key': `approval-${randomUUID()}` };
    const first = ApprovalRequest.parse(
      (await dave.at(native.publicUrl).post(base, good, key).expect(201)).body,
    );
    const replay = ApprovalRequest.parse((await dave.post(base, good, key).expect(201)).body);
    expect(replay.id).toBe(first.id);
    await dave.at(native.publicUrl).post(base, good, h).expect(409); // one open request per exact target
    expect(first).toMatchObject({
      action: 'pull_request.merge',
      status: 'pending',
      requestedBy: { type: 'human', id: ids.dave },
      runId: null,
      policy: { version: 0, requiredApprovals: 1, approverRole: 'admin' },
      approvals: 0,
      target: {
        pullRequestId: prIds[1],
        repositoryId: ids.repo,
        owner: 'acme',
        repo: 'orders',
        number: 1,
        headSha: sha('1'),
        baseBranch: 'main',
      },
      title: `Merge acme/orders#1 at ${sha('1').slice(0, 12)} into main`,
      canDecide: false, // dave is a member; the policy needs an admin
      canExecute: false,
    });
    expect(first.targetDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect((await get(first.id, carol)).canDecide).toBe(true);
    ids.req1 = first.id;
    // An auditor-free tenant: the member who asked cannot read others' rights into it.
    const audit = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'approval_request.created' AND resource_id = $1`,
      [first.id],
    );
    expect(audit.rows[0].n).toBe(1);
  });

  it('refuses self-approval and the wrong role, then executes exactly once', async () => {
    const r = await ask(alice, 2);
    expect(r.canDecide).toBe(false);
    const self = await decide(alice, r.id, 'approve', 403);
    expect(self.body.code).toBe('forbidden');
    await decide(dave, r.id, 'approve', 403); // member below the admin policy
    await alice
      .at(native.publicUrl)
      .post(`/v1/approval-requests/${r.id}/decisions`, { decision: 'approve', reason: 'x' }, h)
      .expect(428);
    await carol
      .at(native.publicUrl)
      .post(
        `/v1/approval-requests/${r.id}/decisions`,
        { decision: 'approve', reason: 'x' },
        ifm(r.version + 5),
      )
      .expect(412);
    await carol
      .at(native.publicUrl)
      .post(
        `/v1/approval-requests/${r.id}/decisions`,
        { decision: 'maybe', reason: 'x' },
        ifm(r.version),
      )
      .expect(400);
    // Not approved yet: nobody can execute.
    await execute(alice, r.id, 409);
    const approved = ApprovalRequest.parse((await decide(carol, r.id, 'approve')).body);
    expect(approved).toMatchObject({ status: 'approved', approvals: 1 });
    expect(approved.decisions).toEqual([
      expect.objectContaining({ actorId: ids.carol, decision: 'approved', policyVersion: 0 }),
    ]);
    await decide(carol, r.id, 'approve', 409); // closed for decisions
    await execute(dave, r.id, 403); // neither approver role nor requester
    expect((await get(r.id)).canExecute).toBe(true); // the human requester may execute

    const done = ApprovalRequest.parse((await execute(alice, r.id)).body);
    expect(done.status).toBe('executed');
    expect(done.execution).toMatchObject({
      by: ids.alice,
      error: null,
      result: {
        merged: true,
        alreadyMerged: false,
        mergeCommitSha: MERGE_SHA,
        pullRequestNumber: 2,
      },
    });
    expect(github.merges.filter((m) => m.number === 2)).toEqual([{ number: 2, sha: sha('2') }]);
    // Idempotent: a second execution returns the recorded result and merges nothing.
    const again = ApprovalRequest.parse(
      (await alice.post(`/v1/approval-requests/${r.id}/execute`, {}, ifm(1)).expect(200)).body,
    );
    expect(again.execution).toEqual(done.execution);
    expect(github.merges.filter((m) => m.number === 2)).toHaveLength(1);
    // Evidence, PR state and audit.
    const ev = await db.su.query(
      `SELECT evidence_type, origin, content_sha256, summary FROM evidence_records WHERE subject_type = 'approval_request' AND subject_id = $1`,
      [r.id],
    );
    expect(ev.rows).toEqual([
      expect.objectContaining({
        evidence_type: 'approval',
        origin: 'github:pulls/merge',
        content_sha256: r.targetDigest,
        summary: expect.objectContaining({
          approvers: [ids.carol],
          executedBy: ids.alice,
          mergeCommitSha: MERGE_SHA,
        }),
      }),
    ]);
    expect(done.execution!.result!.evidenceId).toBeDefined();
    const pr = await db.su.query(`SELECT state, needs_refresh FROM pull_requests WHERE id = $1`, [
      prIds[2],
    ]);
    expect(pr.rows[0]).toEqual({ state: 'merged', needs_refresh: true });
    const audit = await db.su.query(
      `SELECT action FROM audit_events WHERE resource_id = $1 ORDER BY created_at`,
      [r.id],
    );
    expect(audit.rows.map((x) => x.action)).toEqual([
      'approval_request.created',
      'approval_request.approved',
      'approval_request.executed',
    ]);
  });

  it('enforces distinct approvers under a two-approver policy, and re-approval after a policy change', async () => {
    const path = `/v1/companies/${p.company}/approval-policies/pull_request.merge`;
    const attempts = await Promise.all(
      [alice, rustAlice].map((user) =>
        user.put(
          path,
          { requiredApprovals: 2, approverRole: 'admin', expiresAfterHours: 24 },
          ifm(0),
        ),
      ),
    );
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 412]);
    const v1 = attempts.find((r) => r.status === 200)!.body;
    expect(v1).toMatchObject({ version: 1, isDefault: false, requiredApprovals: 2 });
    const r = await ask(dave, 3);
    expect(r.policy).toEqual({ version: 1, requiredApprovals: 2, approverRole: 'admin' });
    expect(new Date(r.expiresAt).getTime() - new Date(r.createdAt).getTime()).toBeCloseTo(
      24 * 3_600_000,
      -4,
    );
    const one = ApprovalRequest.parse((await decide(alice, r.id, 'approve')).body);
    expect(one).toMatchObject({ status: 'pending', approvals: 1 });
    await decide(alice, r.id, 'approve', 409); // the same person cannot count twice
    const two = ApprovalRequest.parse((await decide(carol, r.id, 'approve')).body);
    expect(two).toMatchObject({ status: 'approved', approvals: 2 });

    // The policy changes after approval: execution refuses and the request needs approval again.
    await alice
      .put(path, { requiredApprovals: 1, approverRole: 'owner', expiresAfterHours: 24 }, ifm(1))
      .expect(200);
    const refused = await execute(carol, r.id, 409);
    expect(refused.body.detail).toMatch(/policy changed.*needs approval again/);
    const back = await get(r.id);
    expect(back).toMatchObject({
      status: 'pending',
      approvals: 0,
      policy: { version: 2, requiredApprovals: 1, approverRole: 'owner' },
    });
    expect(back.decisions).toHaveLength(2); // history kept; no longer counting
    expect(github.merges.filter((m) => m.number === 3)).toHaveLength(0);
    await decide(carol, r.id, 'approve', 403); // admin is now below the owner policy
    const again = ApprovalRequest.parse((await decide(alice, r.id, 'approve')).body);
    expect(again).toMatchObject({ status: 'approved', approvals: 1 });
    await execute(carol, r.id, 403); // executor needs the policy role too
    expect(ApprovalRequest.parse((await execute(alice, r.id)).body).status).toBe('executed');
    // Back to the default-like rule for the remaining tests.
    await alice
      .put(path, { requiredApprovals: 1, approverRole: 'admin', expiresAfterHours: 72 }, ifm(2))
      .expect(200);
  });

  it('ignores a forged weaker snapshot: decisions and execution re-take the current policy', async () => {
    const path = `/v1/companies/${p.company}/approval-policies/pull_request.merge`;
    await alice
      .put(path, { requiredApprovals: 2, approverRole: 'admin', expiresAfterHours: 24 }, ifm(3))
      .expect(200);
    // The database derives the snapshot on insert, whatever the inserting role sends.
    const r = await ask(alice, 11);
    expect(r.policy).toEqual({ version: 4, requiredApprovals: 2, approverRole: 'admin' });
    const forge = async (id: string, status: string) => {
      await db.su.query(`SET session_replication_role = replica`);
      await db.su.query(
        `UPDATE approval_requests SET required_approvals = 1, approver_role = 'member', status = $2, expires_at = created_at + interval '700 hours' WHERE id = $1`,
        [id, status],
      );
      await db.su.query(`SET session_replication_role = DEFAULT`);
    };
    await forge(r.id, 'pending');
    // A member would meet the forged snapshot; the current policy needs an admin.
    await decide(dave, r.id, 'approve', 403);
    const one = ApprovalRequest.parse((await decide(carol, r.id, 'approve')).body);
    expect(one).toMatchObject({
      status: 'pending',
      approvals: 1,
      policy: { version: 4, requiredApprovals: 2, approverRole: 'admin' },
    });
    // Re-baselining restarted the expiry from the policy (24 hours), not the forged 700.
    expect(new Date(one.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3_600_000);
    // A forged "approved" with one approval cannot execute either.
    await forge(r.id, 'approved');
    const refused = await execute(alice, r.id, 409);
    expect(refused.body.detail).toMatch(/needs approval again/);
    expect((await get(r.id)).status).toBe('pending');
    expect(github.merges.filter((m) => m.number === 11)).toHaveLength(0);
    await alice
      .put(path, { requiredApprovals: 1, approverRole: 'admin', expiresAfterHours: 72 }, ifm(4))
      .expect(200);
  });

  it('counts only approvers who are still active members with the approver role', async () => {
    const r = await ask(dave, 12);
    await decide(carol, r.id, 'approve');
    await db.su.query(
      `UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.carol, p.tenant],
    );
    try {
      const refused = await execute(alice, r.id, 409);
      expect(refused.body.detail).toMatch(/does not have the approvals/);
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'admin' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.carol, p.tenant],
      );
    }
    expect(github.merges.filter((m) => m.number === 12)).toHaveLength(0);
    expect(ApprovalRequest.parse((await execute(alice, r.id)).body).status).toBe('executed');
  });

  it('executes once under concurrent attempts', async () => {
    const r = await ask(dave, 7);
    await decide(carol, r.id, 'approve');
    const v = (await get(r.id)).version;
    github.mergeDelay.set(7, 500);
    const [x, y] = await Promise.all([
      alice.at(native.publicUrl).post(`/v1/approval-requests/${r.id}/execute`, {}, ifm(v)),
      carol.at(native.publicUrl).post(`/v1/approval-requests/${r.id}/execute`, {}, ifm(v)),
    ]);
    github.mergeDelay.delete(7);
    const statuses = [x.status, y.status].sort();
    expect([
      [200, 200],
      [200, 409],
    ]).toContainEqual(statuses);
    for (const res of [x, y])
      if (res.status === 409) expect(res.body.detail).toMatch(/in progress/);
      else expect(res.body.status).toBe('executed');
    expect(github.merges.filter((m) => m.number === 7)).toHaveLength(1);
  });

  it('refuses a suspended member (no active membership) with a uniform 404', async () => {
    const r = await ask(alice, 13);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, p.tenant],
    );
    try {
      await dave.get(`/v1/approval-requests/${r.id}`, h).expect(404);
      await dave
        .at(native.publicUrl)
        .post(
          `/v1/approval-requests/${r.id}/decisions`,
          { decision: 'approve', reason: 'x' },
          ifm(r.version),
        )
        .expect(404);
      await dave
        .at(native.publicUrl)
        .post(`/v1/approval-requests/${r.id}/execute`, {}, ifm(r.version))
        .expect(404);
      await dave.get(`/v1/companies/${p.company}/approval-requests`, h).expect(404);
      await dave
        .at(native.publicUrl)
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'pull_request.merge', target: { pullRequestId: prIds[13] }, reason: 'x' },
          h,
        )
        .expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, p.tenant],
      );
    }
  });

  it('closes on rejection and frees the target for a new request', async () => {
    const r = await ask(dave, 4);
    expect(ApprovalRequest.parse((await decide(carol, r.id, 'reject')).body).status).toBe(
      'rejected',
    );
    await decide(alice, r.id, 'approve', 409);
    await execute(alice, r.id, 409);
    expect((await ask(dave, 4)).status).toBe('pending');
  });

  it('checks expiry at decision time and at execution time', async () => {
    const r = await ask(dave, 5);
    await db.su.query(
      `UPDATE approval_requests SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [r.id],
    );
    const late = await decide(carol, r.id, 'approve', 409);
    expect(late.body.detail).toMatch(/expired/);
    expect((await get(r.id)).status).toBe('expired');
    const r2 = await ask(dave, 5);
    await decide(carol, r2.id, 'approve');
    await db.su.query(
      `UPDATE approval_requests SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [r2.id],
    );
    expect((await execute(alice, r2.id, 409)).body.detail).toMatch(/expired/);
    expect((await get(r2.id)).status).toBe('expired');
    expect(github.merges.filter((m) => m.number === 5)).toHaveLength(0);
  });

  it('re-checks the live target and the digest immediately before merging', async () => {
    // GitHub moved the head after approval: blocked, recorded as failed, nothing merged.
    const r = await ask(dave, 6);
    await decide(carol, r.id, 'approve');
    github.prs.get(6)!.head = sha('d');
    const moved = await execute(alice, r.id, 409);
    expect(moved.body.detail).toMatch(/head changed from 666666666666 to dddddddddddd/);
    expect(await get(r.id)).toMatchObject({
      status: 'failed',
      execution: { by: ids.alice, result: null, error: expect.stringMatching(/head changed/) },
    });
    expect(github.merges.filter((m) => m.number === 6)).toHaveLength(0);

    // The stored target no longer matches its approved digest (tampered in the database).
    const t = await ask(dave, 8);
    await decide(carol, t.id, 'approve');
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(
      `UPDATE approval_requests SET target = jsonb_set(target, '{headSha}', to_jsonb($2::text)) WHERE id = $1`,
      [t.id, sha('e')],
    );
    await db.su.query(`SET session_replication_role = DEFAULT`);
    expect((await execute(alice, t.id, 409)).body.detail).toMatch(
      /does not match its approved digest/,
    );
    expect(github.merges.filter((m) => m.number === 8)).toHaveLength(0);
  });

  it('records provider refusals redacted, and leaves transient failures retryable', async () => {
    const r = await ask(dave, 9);
    await decide(carol, r.id, 'approve');
    github.mergeStatus.set(9, 502);
    await execute(alice, r.id, 503);
    expect((await get(r.id)).status).toBe('approved');
    github.mergeStatus.set(9, 405);
    const refused = await execute(alice, r.id, 409);
    expect(refused.body.detail).toMatch(/GitHub refused the merge: GitHub returned 405/);
    const failed = await get(r.id);
    expect(failed.status).toBe('failed');
    expect(failed.execution!.error).toContain('[REDACTED]');
    expect(failed.execution!.error).not.toContain('test-only-token');
    github.mergeStatus.delete(9);
  });

  it('lists requests per company and shows them in the approval center', async () => {
    const path = `/v1/companies/${p.company}/approval-requests?status=pending`;
    const [reference, result] = await Promise.all(
      [carol, client(native.publicUrl, 'carol@alpha.test')].map((who) =>
        who.get(path, h).expect(200),
      ),
    );
    expect(result.text).toBe(reference.text);
    expect(result.headers.etag).toBe(reference.headers.etag);
    const pending = ApprovalRequestList.parse(result.body).items;
    expect(pending.map((x) => x.id)).toContain(ids.req1);
    expect(pending.every((x) => x.status === 'pending')).toBe(true);
    await rustAlice.get(`/v1/companies/${p.company}/approval-requests?status=nope`, h).expect(400);
    const center = ApprovalList.parse(
      (
        await client(native.publicUrl, 'carol@alpha.test')
          .get(`/v1/tenants/${p.tenant}/approvals`)
          .expect(200)
      ).body,
    );
    const gated = center.items.filter((i) => i.kind === 'gated_action');
    const one = gated.find((i) => i.id === ids.req1);
    expect(one).toMatchObject({ state: 'pending', canDecide: true, requestedBy: ids.dave });
    const forDave = ApprovalList.parse(
      (
        await client(native.publicUrl, 'dave@alpha.test')
          .get(`/v1/tenants/${p.tenant}/approvals`)
          .expect(200)
      ).body,
    );
    expect(forDave.items.find((i) => i.id === ids.req1)?.canDecide).toBe(false);
    // Closed requests are not listed.
    expect(gated.every((i) => i.state === 'pending' || i.state === 'approved')).toBe(true);
  });

  it('lists executed requests with who asked, approved and executed them (ADR-0216, map)', async () => {
    const path = `/v1/companies/${p.company}/approval-requests?status=executed&limit=100`;
    const read = async (who: 'alice@alpha.test' | 'carol@alpha.test' | 'dave@alpha.test') =>
      ApprovalRequestList.parse((await client(native.publicUrl, who).get(path, h).expect(200)).body)
        .items;
    const executed = await read('alice@alpha.test');
    expect(executed.length).toBeGreaterThan(0);
    for (const r of executed) {
      expect(r.status).toBe('executed');
      expect(r.execution).not.toBeNull();
      expect(r.decisions.some((d) => d.decision === 'approved')).toBe(true);
    }
    // Newest request first, as the map lists them.
    const created = executed.map((r) => r.createdAt);
    expect([...created].sort().reverse()).toEqual(created);
    // Every reader of the approval center reads the same executed requests (no wider, no narrower).
    for (const who of ['carol@alpha.test', 'dave@alpha.test'] as const)
      expect((await read(who)).map((r) => r.id)).toEqual(executed.map((r) => r.id));
    // Another tenant, or no membership here, is a uniform 404.
    for (const headers of [bh, h]) await bob.get(path, headers).expect(404);
  });

  it('isolates tenants with a uniform 404', async () => {
    const id = ids.req1!;
    for (const headers of [bh, h]) {
      await bob.get(`/v1/approval-requests/${id}`, headers).expect(404);
      await bob
        .at(native.publicUrl)
        .post(
          `/v1/approval-requests/${id}/decisions`,
          { decision: 'approve', reason: 'x' },
          { ...headers, 'If-Match': '"1"' },
        )
        .expect(404);
      await bob
        .at(native.publicUrl)
        .post(`/v1/approval-requests/${id}/execute`, {}, { ...headers, 'If-Match': '"1"' })
        .expect(404);
      await bob.get(`/v1/companies/${p.company}/approval-requests`, headers).expect(404);
      await bob.get(`/v1/companies/${p.company}/approval-policies`, headers).expect(404);
      await bob
        .at(native.publicUrl)
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'pull_request.merge', target: { pullRequestId: prIds[7] }, reason: 'x' },
          headers,
        )
        .expect(404);
    }
    // Bob's own company cannot name Alice's pull request.
    await bob
      .at(native.publicUrl)
      .post(
        `/v1/companies/${bp.company}/approval-requests`,
        { action: 'pull_request.merge', target: { pullRequestId: prIds[7] }, reason: 'x' },
        bh,
      )
      .expect(404);
    const bobs = ApprovalRequestList.parse(
      (await bob.get(`/v1/companies/${bp.company}/approval-requests`, bh).expect(200)).body,
    );
    expect(bobs.items).toEqual([]);
  });
});

describe('agent tool request_pull_request_merge (NFR-002)', () => {
  it(
    'creates a pending request through the run-bound worker and never merges',
    { timeout: 120_000 },
    async () => {
      await alice
        .put(
          `/v1/companies/${p.company}/execution-policy`,
          {
            allowedTools: ['task_details', 'request_pull_request_merge'],
            allowedModelRoutes: ['test:scripted'],
            maxSteps: 6,
            maxToolCalls: 6,
            maxTotalTokens: 100_000,
            maxDurationSeconds: 300,
          },
          ifm(0),
        )
        .expect(200);
      const agentId = (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'releaser',
              name: 'Rel',
              roleTitle: 'Release engineer',
              instructions: 'Ask for merges of reviewed pull requests.',
              allowedTools: ['task_details', 'request_pull_request_merge'],
              modelRoute: 'test:scripted',
            },
            h,
          )
          .expect(201)
      ).body.id as string;
      const task = (await alice.get(`/v1/tasks/${ids.task}`, h).expect(200)).body.task;
      await alice
        .post(`/v1/tasks/${ids.task}/transitions`, { to: 'ready', reason: 'go' }, ifm(task.version))
        .expect(200);
      let seenPrs: unknown;
      model = new ScriptedModel((step, messages) => {
        switch (step) {
          case 0:
            return { toolCalls: [call('task_details')] };
          case 1:
            seenPrs = messages.at(-1)?.content;
            return {
              toolCalls: [
                call('request_pull_request_merge', {
                  pullRequestNumber: 10,
                  reason: 'Tests pass; reviewed.',
                }),
                call('request_pull_request_merge', { pullRequestNumber: 10, reason: 'Again.' }),
                call('request_pull_request_merge', {
                  pullRequestNumber: 2,
                  reason: 'Already merged one.',
                }),
                call('request_pull_request_merge', { pullRequestNumber: 99, reason: 'Missing.' }),
              ],
            };
          default:
            return { content: 'Asked for the merge of #10.' };
        }
      });
      const run = AgentRun.parse(
        (await alice.post(`/v1/tasks/${ids.task}/runs`, { agentId }, h).expect(202)).body,
      );
      expect(run.effectiveTools).toEqual(['request_pull_request_merge', 'task_details']);
      const done = AgentRun.parse(
        await waitForRun(
          alice,
          p.tenant,
          run.id,
          (x) => x.state !== 'queued' && x.state !== 'running',
          100_000,
        ),
      );
      expect(done.state).toBe('succeeded');
      expect(String(seenPrs)).toContain('"number":10');

      const ev = await events(alice, p.tenant, run.id);
      const ok = ev.filter(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'request_pull_request_merge',
      );
      expect(ok).toHaveLength(1);
      const failed = ev.filter(
        (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'request_pull_request_merge',
      );
      expect(failed.map((e) => e.payload.error)).toEqual([
        expect.stringMatching(/already open/),
        'pull request #2 is merged',
        'this task has no pull request #99',
      ]);
      const reqId = ok[0]!.payload.approvalRequestId as string;
      const r = await get(reqId);
      expect(r).toMatchObject({
        status: 'pending',
        requestedBy: { type: 'agent', id: agentId },
        runId: run.id,
        target: { number: 10, headSha: sha('0'), pullRequestId: prIds[10] },
        policy: { version: 5, requiredApprovals: 1, approverRole: 'admin' },
      });
      // The worker never merges.
      expect(github.merges.filter((m) => m.number === 10)).toHaveLength(0);
      // Separation of duties: the person who started the run cannot approve it.
      expect(r.canDecide).toBe(false);
      const sod = await decide(alice, reqId, 'approve', 403);
      expect(sod.body.detail).toMatch(/started the run/);
      expect((await get(reqId, carol)).canDecide).toBe(true);
      await decide(carol, reqId, 'approve');
      // A person executes it: alice did not approve, and holds the approver role.
      expect(ApprovalRequest.parse((await execute(alice, reqId)).body).status).toBe('executed');
      expect(github.merges.filter((m) => m.number === 10)).toEqual([{ number: 10, sha: sha('0') }]);
      const audit = await db.su.query(
        `SELECT actor_type, actor_id FROM audit_events WHERE action = 'approval_request.created' AND resource_id = $1`,
        [reqId],
      );
      expect(audit.rows).toEqual([{ actor_type: 'agent', actor_id: agentId }]);
    },
  );
});

describe('sole approver (ADR-0050)', () => {
  const policyPath = () => `/v1/companies/${p.company}/approval-policies/pull_request.merge`;
  const policy = async () =>
    ApprovalPolicyList.parse(
      (await alice.get(`/v1/companies/${p.company}/approval-policies`, h).expect(200)).body,
    ).items.find((x) => x.action === 'pull_request.merge')!;
  const setSole = async (allowSoleApprover: boolean) => {
    const cur = await policy();
    await rustAlice
      .put(
        policyPath(),
        { requiredApprovals: 1, approverRole: 'admin', expiresAfterHours: 72, allowSoleApprover },
        ifm(cur.version),
      )
      .expect(200);
  };
  const setCarol = (state: 'active' | 'suspended') =>
    db.su.query(`UPDATE memberships SET state = $2 WHERE tenant_id = $1 AND user_id = $3`, [
      p.tenant,
      state,
      ids.carol,
    ]);

  it('lets the requester decide only while the policy allows it and nobody else can', async () => {
    try {
      // Policy off: alone or not, a self-decision is refused.
      await setCarol('suspended');
      await openPr(91);
      const off = await ask(alice, 91);
      expect(off).toMatchObject({ canDecide: false, decideAsSoleApprover: false });
      await decide(alice, off.id, 'approve', 403);

      // Policy on, but another admin is active: still refused.
      await setSole(true);
      expect((await policy()).allowSoleApprover).toBe(true);
      await setCarol('active');
      const busy = await get(off.id);
      expect(busy).toMatchObject({ canDecide: false, decideAsSoleApprover: false });
      await decide(alice, off.id, 'approve', 403);

      // Policy on and alice is the only admin-or-higher member: allowed, and recorded as such.
      await setCarol('suspended');
      const alone = await get(off.id);
      expect(alone).toMatchObject({ canDecide: true, decideAsSoleApprover: true });
      const done = ApprovalRequest.parse((await decide(alice, off.id, 'approve')).body);
      expect(done.status).toBe('approved');
      expect(done.decisions).toEqual([
        expect.objectContaining({ actorId: ids.alice, decision: 'approved', soleApprover: true }),
      ]);
      const audit = await db.su.query<{ m: { soleApprover?: boolean } }>(
        `SELECT event_metadata AS m FROM audit_events WHERE resource_id = $1 AND action = 'approval_request.approved'`,
        [off.id],
      );
      expect(audit.rows.map((r) => r.m.soleApprover)).toEqual([true]);

      // A member below the approver role never gets the exception, even alone.
      await openPr(92);
      const member = await ask(dave, 92);
      expect(member).toMatchObject({ canDecide: false, decideAsSoleApprover: false });
      await decide(dave, member.id, 'approve', 403);
    } finally {
      await setCarol('active');
      await setSole(false);
    }
  });

  it('is enforced by the database: the flag needs a self-decision, a policy and no one else', async () => {
    await openPr(93);
    const r = await ask(alice, 93);
    const insert = (actor: string, sole: boolean) =>
      db.su.query(
        `INSERT INTO approval_decisions (tenant_id, company_id, request_id, actor_id, decision, reason, policy_version, sole_approver)
         VALUES ($1,$2,$3,$4,'approved','x',0,$5)`,
        [p.tenant, p.company, r.id, actor, sole],
      );
    // Someone else's decision may not claim the flag.
    await expect(insert(ids.carol!, true)).rejects.toThrow(/only for a decision on your own/);
    // A self-decision with the flag, while the policy is off.
    await expect(insert(ids.alice!, true)).rejects.toThrow(/does not allow a sole approver/);
    // Without the flag, the original rule.
    await expect(insert(ids.alice!, false)).rejects.toThrow(/cannot decide their own/);
    await setSole(true);
    try {
      // Policy on but carol (admin) is active.
      await expect(insert(ids.alice!, true)).rejects.toThrow(/another member can decide/);
    } finally {
      await setSole(false);
    }
  });
});
