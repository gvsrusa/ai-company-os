import { startNativeTools } from '../support/native-tool.js';
import { githubTransport } from '../support/github-transport.js';
import { createHash, randomUUID } from 'node:crypto';
import { recordedSnapshot, snapshotDigest } from '@aicos/database';
import { canonicalJson } from '@aicos/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  ContractEvidence,
  ContractEvidenceException,
  InvitationCreated,
  PullRequestImpactCheck,
  RepositoryMergePolicy,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0063: contract evidence before a protected pull request merge. With the repository policy
 * on, a pull_request.merge approval binds a fresh impact check (head, interfaces, baselines,
 * registered consumers); decisions and execution re-check it, and a non-clean result needs an
 * owner's or admin's exception for that exact check.
 *
 * GitHub is a local stand-in for its REST API (contents, pulls, merge); the real adapter talks
 * HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens, the catalog's
 * contract diff and registered consumers.
 */
let tools: Awaited<ReturnType<typeof startNativeTools>>;
let evidenceSeq = 20;
async function agentRequest(number: number) {
  const result = await tools.call(
    p.tenant,
    ids.mergerRun!,
    (evidenceSeq += 3),
    'request_pull_request_merge',
    { pullRequestNumber: number, reason: 'Reviewed by agent.' },
  );
  expect(result.allowed).toBe(true);
  return JSON.parse(result.content.split('\n')[1]!) as { message?: string; status?: string };
}
let db: TestDatabase;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner (requests)
let carol: ApiClient; // admin (approves)
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const SPEC = 'specs/orders.json';
const MOVED_SPEC = 'contracts/orders.json';
let beforeFileReply: (() => Promise<void>) | undefined;

const github = {
  files: new Map<string, string>(),
  prs: new Map<number, { head: string; state: 'open' | 'merged' }>(),
  merges: [] as number[],
  /** Every contents read answers 503 (an outage). */
  down: false,
};

beforeAll(async () => {
  transport = await githubTransport((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    const q = new URLSearchParams(query);
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', async () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const spec = [SPEC, MOVED_SPEC].find(
        (file) => path === `/repos/acme/orders/contents/${file}`,
      );
      if (req.method === 'GET' && spec) {
        if (beforeFileReply) await beforeFileReply();
        if (github.down) return reply(503, { message: 'Service Unavailable' });
        const content = github.files.get(`${q.get('ref')}:${spec}`);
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
  db = await createTestDatabase();
  const ref = 'env:MOCK_GITHUB_TOKEN';
  native = await startNative(db.runtimeUrl, {
    ...transport.env,
    SHARED_SECRET_REFS: ref,
    MOCK_GITHUB_TOKEN: 'test-only-token',
  });
  alice = client(native.publicUrl, 'alice@alpha.test');
  carol = client(native.publicUrl, 'carol@alpha.test');
  dave = client(native.publicUrl, 'dave@alpha.test');
  bob = client(native.publicUrl, 'bob@beta.test');
  const tenant = await createTenant(alice, 'contract-evidence');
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
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'contract-evidence-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  // A registered consumer: Analytics depends on Orders 1.0.0 in staging.
  await alice
    .post(
      `/v1/applications/${p.analyticsApp}/dependencies`,
      { interfaceVersionId: p.ordersV1, environment: 'staging' },
      h,
    )
    .expect(201);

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
  ids.otherRepo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/analytics' },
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
  const agent = await db.su.query<{ id: string }>(
    `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
     VALUES ($1,$2,'evidence-agent','Evidence','Engineer','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
    [p.tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
  );
  ids.run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', $5, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
      [ids.task, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, ids.alice],
    )
  ).rows[0]!.id;
  // Keep the completed producer and the active reviewer as different runs of the same task.
  ids.mergerRun = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs
    (tenant_id,company_id,project_id,task_id,agent_id,agent_version,instructions_digest,model_provider,model_id,adapter_id,workflow_id,limits,effective_tools,initiated_by,state)
    SELECT tenant_id,company_id,project_id,task_id,agent_id,agent_version,instructions_digest,model_provider,model_id,adapter_id,$2,limits,'{request_pull_request_merge}',initiated_by,'running'
    FROM agent_runs WHERE id=$1 RETURNING id`,
      [ids.run, `wf-${randomUUID()}`],
    )
  ).rows[0]!.id;
  tools = await startNativeTools(db.name);
}, 180_000);

afterAll(async () => {
  await tools?.stop();
  await stopNative(native?.child);
  await transport?.close();
  await db?.drop();
});

/** An open pull request of acme/orders at `head` (tracked and mirrored on GitHub). */
const openPr = async (n: number, head: string) => {
  github.prs.set(n, { head, state: 'open' });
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
/** A force-push, as the next refresh records it. */
const forcePush = async (n: number, prId: string, head: string) => {
  github.prs.get(n)!.head = head;
  await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [prId, head]);
};
const check = async (prId: string, head: string) =>
  PullRequestImpactCheck.parse(
    (
      await alice
        .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: head }, h)
        .expect(201)
    ).body,
  );
const ask = (prId: string, as: ApiClient = alice) =>
  as.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'pull_request.merge', target: { pullRequestId: prId }, reason: 'Reviewed.' },
    h,
  );
const get = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const decide = async (id: string, status: number, as: ApiClient = carol) =>
  as
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'ok' },
      ifm((await get(id)).version),
    )
    .expect(status);
const execute = async (id: string, status: number) =>
  alice
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm((await get(id)).version))
    .expect(status);
const evidence = async (prId: string, as: ApiClient = alice) =>
  ContractEvidence.parse(
    (await as.get(`/v1/pull-requests/${prId}/contract-evidence`, h).expect(200)).body,
  );
const policyPath = () => `/v1/repositories/${ids.repo}/merge-policy`;

describe('contract evidence for merge (ADR-0063)', () => {
  it('policy off: a merge is requested, approved and executed exactly as before', async () => {
    const original = await alice.get(policyPath(), h).expect(200);
    const rust = await alice.get(policyPath(), h).expect(200);
    expect(rust.text).toBe(original.text);
    expect(rust.headers.etag).toBe(original.headers.etag);
    const pol = RepositoryMergePolicy.parse(rust.body);
    expect(pol).toMatchObject({
      requireContractEvidence: false,
      version: 0,
      registeredContracts: 1,
    });
    const prId = await openPr(1, sha('1'));
    expect(await evidence(prId)).toMatchObject({
      required: false,
      state: 'not_required',
      check: null,
    });
    const r = await ask(prId).expect(201);
    const req = ApprovalRequest.parse(r.body);
    expect(req.target).not.toHaveProperty('contractEvidence');
    await decide(req.id, 200);
    const done = ApprovalRequest.parse((await execute(req.id, 200)).body);
    expect(done.status).toBe('executed');
    expect(github.merges).toContain(1);
  });

  it('only an owner or admin turns the policy on, with If-Match, audited; not where nothing is registered', async () => {
    await dave
      .put(policyPath(), { requireContractEvidence: true }, { ...h, 'If-Match': '"0"' })
      .expect(403);
    await alice.put(policyPath(), { requireContractEvidence: true }, h).expect(428);
    await alice
      .put(policyPath(), { requireContractEvidence: true, extra: 1 }, { ...h, 'If-Match': '"0"' })
      .expect(400);
    await alice
      .put(
        `/v1/repositories/${ids.otherRepo}/merge-policy`,
        { requireContractEvidence: true },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(409);
    const on = await alice
      .put(policyPath(), { requireContractEvidence: true }, { ...h, 'If-Match': '"0"' })
      .expect(200);
    expect(on.headers.etag).toBe('"1"');
    expect(RepositoryMergePolicy.parse(on.body)).toMatchObject({
      requireContractEvidence: true,
      version: 1,
      updatedBy: ids.alice,
    });
    const visible = await alice.get(policyPath(), h).expect(200);
    expect(visible.text).toBe(on.text);
    await alice.get(policyPath(), { ...h, 'If-None-Match': on.headers.etag }).expect(304);
    // Stale version.
    await carol
      .put(policyPath(), { requireContractEvidence: false }, { ...h, 'If-Match': '"0"' })
      .expect(412);
    const audit = await db.su.query(
      `SELECT 1 FROM audit_events WHERE action = 'repository.merge_policy_updated' AND resource_id = $1`,
      [ids.repo],
    );
    expect(audit.rowCount).toBe(1);
    // Another tenant: not found.
    await bob.get(policyPath(), bh).expect(404);
    await bob
      .put(policyPath(), { requireContractEvidence: false }, { ...bh, 'If-Match': '"1"' })
      .expect(404);
  });

  it('refuses a request without a check, and a provider outage records no clean result', async () => {
    const prId = await openPr(2, sha('2'));
    fileAt(sha('2'), ordersV1());
    const none = await ask(prId).expect(409);
    expect(none.body.code).toBe('contract_evidence_required');
    expect((await agentRequest(2)).message).toContain('contract_evidence_required:');
    github.down = true;
    try {
      await alice
        .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: sha('2') }, h)
        .expect(503);
    } finally {
      github.down = false;
    }
    expect(await evidence(prId)).toMatchObject({ required: true, state: 'missing', check: null });
    expect((await ask(prId).expect(409)).body.code).toBe('contract_evidence_required');
  });

  it('a force-push after the check refuses the request, the decision and the execution', async () => {
    const prId = await openPr(3, sha('3'));
    fileAt(sha('3'), ordersV1());
    const c = await check(prId, sha('3'));
    expect(c).toMatchObject({ status: 'complete', compatibility: 'compatible' });
    expect(await evidence(prId)).toMatchObject({ state: 'clean', canRecordException: false });
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    expect(req.target.contractEvidence).toMatchObject({ checkId: c.id });
    // A duplicate proves that the native agent bound exactly the API's evidence digest.
    expect((await agentRequest(3)).message).toContain('already open');
    expect(
      (await alice.get(`/v1/approval-requests/${req.id}/contract-evidence`, h).expect(200)).body
        .state,
    ).toBe('clean');
    await forcePush(3, prId, sha('4'));
    // The decision is refused; nothing is recorded.
    const d = await decide(req.id, 409);
    expect(d.body.code).toBe('contract_evidence_stale');
    expect((await get(req.id)).decisions).toHaveLength(0);
    // A new request is refused until the check is run again.
    const again = await ask(prId).expect(409);
    expect(again.body.code).toBe('contract_evidence_stale');
    expect(again.body.detail).toContain('head changed');
    expect((await agentRequest(3)).message).toMatch(/contract_evidence_stale: .*head changed/);
    const bound = ContractEvidence.parse(
      (await alice.get(`/v1/approval-requests/${req.id}/contract-evidence`, h).expect(200)).body,
    );
    expect(bound).toMatchObject({ state: 'stale', check: { id: c.id } });

    // Approved first, then force-pushed: the execution fails and closes the request.
    fileAt(sha('4'), ordersV1());
    await check(prId, sha('4'));
    const req2 = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    await decide(req2.id, 200);
    await forcePush(3, prId, sha('5'));
    const x = await execute(req2.id, 409);
    expect(x.body.code).toBe('contract_evidence_stale');
    expect((await get(req2.id)).status).toBe('failed');
    expect(github.merges).not.toContain(3);
  });

  it('refuses a bound merge and an in-flight check when the registered source moves at the same head', async () => {
    const number = 14;
    const head = sha('a');
    const prId = await openPr(number, head);
    fileAt(head, ordersV1());
    const original = await check(prId, head);
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    const saved = await db.su.query('SELECT * FROM pull_request_impact_checks WHERE id=$1', [
      original.id,
    ]);
    const snapshot = recordedSnapshot(saved.rows[0]);
    expect(snapshot.interfaces.map((i) => i.sourcePath)).toEqual([SPEC]);
    // Outstanding merge approvals use the original checksum, before paths were compared.
    const historical = JSON.parse(
      JSON.stringify(snapshot, (key, value: unknown) => (key === 'sourcePath' ? undefined : value)),
    );
    const digest = `sha256:${createHash('sha256').update(canonicalJson(historical)).digest('hex')}`;
    expect(snapshotDigest(snapshot)).toBe(digest);
    expect(req.target.contractEvidence).toMatchObject({
      checkId: original.id,
      evidenceDigest: digest,
    });
    await decide(req.id, 200);

    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    beforeFileReply = () => {
      started.resolve(undefined);
      return release.promise;
    };
    const checking = alice
      .post(`/v1/pull-requests/${prId}/impact-checks`, { expectedHeadSha: head }, h)
      .then((response) => response);
    const source = (path: string) =>
      alice
        .patch(
          `/v1/interfaces/${p.ordersInterface}`,
          { sourceRepositoryId: ids.repo, sourcePath: path },
          h,
        )
        .expect(200);
    try {
      await Promise.race([
        started.promise,
        checking.then(() => {
          throw new Error('check did not read the registered file');
        }),
      ]);
      await source(MOVED_SPEC);
      release.resolve(undefined);
      expect((await checking).status).toBe(412);
      const stale = await evidence(prId);
      expect(stale).toMatchObject({
        state: 'stale',
        staleReasons: ['interfaces_changed'],
        check: { id: original.id },
      });
      expect((await ask(prId).expect(409)).body.code).toBe('contract_evidence_stale');
      expect((await execute(req.id, 409)).body.code).toBe('contract_evidence_stale');
      expect(github.merges).not.toContain(number);

      github.files.set(`${head}:${MOVED_SPEC}`, JSON.stringify(ordersV1()));
      const current = await check(prId, head);
      expect(current).toMatchObject({ stale: false, headSha: head });
      expect(current.interfaces.map((i) => i.sourcePath)).toEqual([MOVED_SPEC]);
      expect((await ask(prId).expect(201)).body.target.contractEvidence.checkId).toBe(current.id);
    } finally {
      beforeFileReply = undefined;
      release.resolve(undefined);
      await checking;
      await source(SPEC);
    }
  });

  it('a consumer registered after the check refuses the execution', async () => {
    const prId = await openPr(5, sha('6'));
    fileAt(sha('6'), ordersV1());
    await check(prId, sha('6'));
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    await decide(req.id, 200);
    // A second consumer (Billing) registers its dependency after the check.
    const product = (
      await alice
        .post(`/v1/companies/${p.company}/products`, { slug: 'billing', name: 'Billing' }, h)
        .expect(201)
    ).body.id as string;
    const billing = (
      await alice
        .post(
          `/v1/companies/${p.company}/applications`,
          {
            slug: 'billing',
            name: 'Billing',
            productId: product,
            owningProjectId: p.analyticsProject,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    await alice
      .post(
        `/v1/applications/${billing}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(201);
    expect((await evidence(prId)).staleReasons).toEqual(['consumers_changed']);
    const x = await execute(req.id, 409);
    expect(x.body.code).toBe('contract_evidence_stale');
    expect(x.body.detail).toContain('consumers changed');
    expect(github.merges).not.toContain(5);
  });

  it('an unreadable spec (unknown) is refused without an exception and allowed with one', async () => {
    const prId = await openPr(6, sha('7'));
    github.files.set(`${sha('7')}:${SPEC}`, '{ not json');
    const c = await check(prId, sha('7'));
    expect(c).toMatchObject({ status: 'partial', compatibility: 'unknown', stale: false });
    expect(await evidence(prId)).toMatchObject({
      state: 'exception_required',
      canRecordException: true,
    });
    expect((await evidence(prId, dave)).canRecordException).toBe(false);
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    const d = await decide(req.id, 409);
    expect(d.body.code).toBe('contract_evidence_required');

    const path = `/v1/pull-requests/${prId}/impact-checks/${c.id}/exception`;
    // A member cannot record it; another tenant cannot see it; a reason is required.
    await dave.post(path, { reason: 'Spec is generated later.' }, h).expect(403);
    await bob.post(path, { reason: 'x' }, bh).expect(404);
    await bob.get(`/v1/pull-requests/${prId}/contract-evidence`, bh).expect(404);
    await bob.get(`/v1/approval-requests/${req.id}/contract-evidence`, bh).expect(404);
    await alice.post(path, { reason: '   ' }, h).expect(400);
    const e = ContractEvidenceException.parse(
      (
        await alice
          .post(path, { reason: 'Spec is generated at release; checked by hand.' }, h)
          .expect(201)
      ).body,
    );
    expect(e).toMatchObject({ checkId: c.id, headSha: sha('7'), compatibility: 'unknown' });
    expect((await alice.post(path, { reason: 'again' }, h).expect(409)).body.code).toBe('conflict');
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'pull_request.contract_exception_recorded' AND resource_id = $1`,
      [prId],
    );
    expect(audit.rows[0]?.event_metadata).toMatchObject({
      checkId: c.id,
      compatibility: 'unknown',
    });
    expect(await evidence(prId)).toMatchObject({ state: 'excepted', exception: { id: e.id } });

    await decide(req.id, 200);
    const done = ApprovalRequest.parse((await execute(req.id, 200)).body);
    expect(done.status).toBe('executed');
    expect(github.merges).toContain(6);
  });

  it('an exception is refused for a clean check and for a stale one', async () => {
    const prId = await openPr(7, sha('8'));
    fileAt(sha('8'), ordersV1());
    const clean = await check(prId, sha('8'));
    await alice
      .post(`/v1/pull-requests/${prId}/impact-checks/${clean.id}/exception`, { reason: 'x' }, h)
      .expect(409);
    await db.su.query(`UPDATE pull_requests SET head_sha = $2 WHERE id = $1`, [prId, sha('9')]);
    github.files.set(`${sha('9')}:${SPEC}`, '{ nope');
    const unknown = await check(prId, sha('9'));
    await forcePush(7, prId, sha('a'));
    const r = await carol
      .post(`/v1/pull-requests/${prId}/impact-checks/${unknown.id}/exception`, { reason: 'x' }, h)
      .expect(409);
    expect(r.body.code).toBe('contract_evidence_stale');
  });

  it('turning the policy off restores unchanged behaviour', async () => {
    const cur = RepositoryMergePolicy.parse((await alice.get(policyPath(), h).expect(200)).body);
    await carol
      .put(
        policyPath(),
        { requireContractEvidence: false },
        { ...h, 'If-Match': `"${cur.version}"` },
      )
      .expect(200);
    const prId = await openPr(8, sha('d'));
    const req = ApprovalRequest.parse((await ask(prId).expect(201)).body);
    expect(req.target).not.toHaveProperty('contractEvidence');
    await decide(req.id, 200);
    expect(ApprovalRequest.parse((await execute(req.id, 200)).body).status).toBe('executed');
  });
});

function fileAt(ref: string, json: unknown) {
  github.files.set(`${ref}:${SPEC}`, JSON.stringify(json));
}
