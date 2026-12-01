import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ApprovalRequest,
  Connection,
  InvitationCreated,
  PullRequest,
  Repository,
  TaskEvidence,
} from '@aicos/contracts';
import { GitHubRepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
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
 * M4 exit gate (engineering half): a task on a real GitHub repository is worked in the sandbox,
 * published as a real pull request, and its CI result is reconciled back as evidence.
 * Needs GITHUB_TOKEN (repo scope), AICOS_DEMO_REPO=owner/name, Docker and Temporal.
 * The model is scripted so the code change is deterministic; the real-model loop is in e2e.
 */
const token = process.env.GITHUB_TOKEN;
const demo = process.env.AICOS_DEMO_REPO;
const dockerUp = (() => {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const enabled = Boolean(token && demo && dockerUp);
/** The gated merge needs only GitHub (no sandbox). */
const mergeEnabled = Boolean(token && demo);

const MONEY = `/** Formats integer cents as a US dollar string, e.g. 1234 -> "$12.34". */
export function formatCents(cents) {
  if (!Number.isInteger(cents) || cents < 0) throw new RangeError('cents must be a non-negative integer');
  return '$' + Math.floor(cents / 100) + '.' + String(cents % 100).padStart(2, '0');
}
`;
const MONEY_TEST = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatCents } from '../src/money.js';

test('formats cents as dollars', () => {
  assert.equal(formatCents(1234), '$12.34');
  assert.equal(formatCents(5), '$0.05');
});

test('rejects negative amounts', () => {
  assert.throws(() => formatCents(-1), RangeError);
});
`;

describe.skipIf(!enabled)('coding loop against a real GitHub repository', () => {
  let db: TestDatabase;
  let api: RustTestApi;
  let worker: TestWorker;
  let alice: ApiClient;
  let p: Portfolio;
  let h: Record<string, string>;
  let prNumber: number | undefined;
  const taskQueue = `coding-${randomUUID()}`;
  const [owner, name] = (demo ?? '/').split('/') as [string, string];
  let model: ScriptedModel;

  beforeAll(async () => {
    // Single-organization install: the operator shares the platform GitHub token (ADR-0028).
    process.env.SHARED_SECRET_REFS = 'env:GITHUB_TOKEN';
    db = await createTestDatabase();
    api = await startRustApi(db, { taskQueue });
    worker = await startTestWorker(db, taskQueue, () => model);
    alice = await api.as('alice@alpha.test');
    const tenant = await createTenant(alice, 'coding-tenant');
    p = await seedPortfolio(alice, tenant);
    h = { 'X-Tenant-Id': tenant };
  }, 180_000);

  afterAll(async () => {
    if (prNumber && token) {
      // Keep the demo repository tidy: close the test PR and delete its branch.
      const gh = new GitHubRepositoryService(token);
      const pr = await gh.getPullRequest(owner, name, prNumber).catch(() => null);
      await fetch(`https://api.github.com/repos/${owner}/${name}/pulls/${prNumber}`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        body: JSON.stringify({ state: 'closed' }),
      });
      if (pr)
        await fetch(
          `https://api.github.com/repos/${owner}/${name}/git/refs/heads/${pr.headBranch}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
          },
        );
    }
    await worker?.stop();
    await api?.close();
    await db?.drop();
  });

  it('verifies the connection and repository against GitHub', async () => {
    const conn = Connection.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/connections`,
            { displayName: 'GitHub', credentialRef: 'env:GITHUB_TOKEN' },
            h,
          )
          .expect(201)
      ).body,
    );
    const v = Connection.parse(
      (await alice.post(`/v1/connections/${conn.id}/verify`, {}, h).expect(200)).body,
    );
    expect(v.status).toBe('active');
    expect(v.accountLogin).toBe(owner);
    const repo = Repository.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/repositories`,
            { url: `https://github.com/${owner}/${name}` },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(repo.verificationStatus).toBe('unverified');
    const verified = Repository.parse(
      (
        await alice
          .post(`/v1/repositories/${repo.id}/verify`, { connectionId: conn.id }, h)
          .expect(200)
      ).body,
    );
    expect(verified).toMatchObject({
      verificationStatus: 'verified',
      sourceSystem: 'github',
      defaultBranch: 'main',
      visibility: 'private',
    });
    expect(verified.observedAt).not.toBeNull();
  });

  it(
    'works the task in the sandbox and opens a real pull request with evidence',
    { timeout: 300_000 },
    async () => {
      const repoId = (
        await db.su.query<{ id: string }>(`SELECT id FROM repositories WHERE tenant_id = $1`, [
          h['X-Tenant-Id'],
        ])
      ).rows[0]!.id;
      await alice
        .put(
          `/v1/companies/${p.company}/execution-policy`,
          {
            allowedTools: [
              'task_details',
              'workspace_list',
              'workspace_read',
              'workspace_write',
              'run_tests',
            ],
            allowedModelRoutes: ['test:scripted'],
            maxSteps: 8,
            maxToolCalls: 12,
            maxTotalTokens: 200_000,
            maxDurationSeconds: 900,
          },
          { ...h, 'If-Match': '"0"' },
        )
        .expect(200);
      const agentId = (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'dev',
              name: 'Devi',
              roleTitle: 'Engineer',
              instructions: 'Make small, tested changes.',
              allowedTools: ['workspace_list', 'workspace_read', 'workspace_write', 'run_tests'],
              modelRoute: 'test:scripted',
            },
            h,
          )
          .expect(201)
      ).body.id;
      const taskId = (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/tasks`,
            {
              title: 'Add formatCents helper',
              acceptanceCriteria: ['formatCents(1234) returns "$12.34"', 'Covered by tests'],
              repositoryId: repoId,
            },
            h,
          )
          .expect(201)
      ).body.id;
      await alice
        .post(
          `/v1/tasks/${taskId}/transitions`,
          { to: 'ready', reason: 'go' },
          { ...h, 'If-Match': '"1"' },
        )
        .expect(200);

      model = new ScriptedModel((step) => {
        switch (step) {
          case 0:
            return {
              toolCalls: [
                call('workspace_list'),
                call('workspace_read', { path: 'src/orders.js' }),
              ],
            };
          case 1:
            return {
              toolCalls: [
                call('workspace_write', { path: 'src/money.js', content: MONEY }),
                call('workspace_write', { path: 'test/money.test.js', content: MONEY_TEST }),
                call('workspace_write', { path: '../escape.js', content: 'x' }),
              ],
            };
          case 2:
            return { toolCalls: [call('run_tests')] };
          default:
            return { content: 'Added formatCents with tests; all tests pass in the sandbox.' };
        }
      });
      const run = AgentRun.parse(
        (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
      );
      expect(run.effectiveTools).toEqual([
        'run_tests',
        'workspace_list',
        'workspace_read',
        'workspace_write',
      ]);
      const done = AgentRun.parse(
        await waitForRun(
          alice,
          h['X-Tenant-Id']!,
          run.id,
          (r) => r.state !== 'queued' && r.state !== 'running',
          280_000,
        ),
      );
      expect(done.state).toBe('succeeded');
      expect(done.output).toMatch(
        /Pull request: https:\/\/github\.com\/.+\/pull\/\d+ \(sandbox tests passed\)/,
      );

      const ev = await events(alice, h['X-Tenant-Id']!, run.id);
      const types = ev.map((e) => e.type);
      expect(types).toContain('WORKSPACE_PREPARED');
      expect(types).toContain('PR_OPENED');
      const escape = ev.find(
        (e) => e.type === 'TOOL_FAILED' && String(e.payload.error).includes('not allowed'),
      );
      expect(escape, 'path traversal write must fail inside the tool').toBeDefined();
      const sandboxRun = ev.find(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'run_tests',
      );
      expect(sandboxRun?.payload.exitCode).toBe(0);

      const evidence = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${taskId}/evidence`, h).expect(200)).body,
      );
      expect(evidence.pullRequests).toHaveLength(1);
      const pr = evidence.pullRequests[0]!;
      prNumber = pr.number;
      expect(pr).toMatchObject({
        state: 'open',
        baseBranch: 'main',
        headBranch: `aicos/run-${run.id}`,
      });
      expect(evidence.evidence.map((e) => e.evidenceType).sort()).toEqual([
        'provider_test',
        'pull_request',
      ]);
      expect(evidence.task.state).toBe('in_review');

      // The PR on GitHub contains exactly the agent's files.
      const files = (await (
        await fetch(`https://api.github.com/repos/${owner}/${name}/pulls/${pr.number}/files`, {
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
        })
      ).json()) as { filename: string }[];
      expect(files.map((f) => f.filename).sort()).toEqual(['src/money.js', 'test/money.test.js']);

      // CI on GitHub runs `node --test`; reconcile until it finishes (bounded wait).
      let latest = PullRequest.parse(
        (await alice.post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(200)).body,
      );
      const until = Date.now() + 240_000;
      while (
        (latest.checksStatus === 'pending' || latest.checksStatus === 'unknown') &&
        Date.now() < until
      ) {
        await new Promise((r) => setTimeout(r, 10_000));
        latest = PullRequest.parse(
          (await alice.post(`/v1/pull-requests/${pr.id}/refresh`, {}, h).expect(200)).body,
        );
      }
      // The CI verdict is whatever GitHub reports. (On the development account, Actions jobs for
      // private repositories are currently refused for billing reasons, so `failure` is expected
      // there; the platform must record that, never a pass.)
      expect(['success', 'failure']).toContain(latest.checksStatus);
      const after = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${taskId}/evidence`, h).expect(200)).body,
      );
      const ci = after.evidence.find((e) => e.evidenceType === 'ci_check');
      expect((ci?.summary as { status: string } | undefined)?.status).toBe(latest.checksStatus);
    },
  );
});

it.skipIf(enabled)(
  'live coding loop needs GITHUB_TOKEN, AICOS_DEMO_REPO and Docker (skipped)',
  () => {
    expect(enabled).toBe(false);
  },
);

/**
 * NFR-002 / OPS-003 live gate: a pull request created through the adapter on the real demo
 * repository is merged only after a second person approves, and only through the approval
 * execution path (which re-reads the live head first). Needs GITHUB_TOKEN and AICOS_DEMO_REPO.
 */
describe.skipIf(!mergeEnabled)('gated merge against a real GitHub repository', () => {
  let db: TestDatabase;
  let api: RustTestApi;
  let alice: ApiClient;
  let carol: ApiClient;
  let h: Record<string, string>;
  let p: Portfolio;
  let branch: string | undefined;
  const savedShared = process.env.SHARED_SECRET_REFS;
  const [owner, name] = (demo ?? '/').split('/') as [string, string];

  beforeAll(async () => {
    process.env.SHARED_SECRET_REFS = 'env:GITHUB_TOKEN';
    db = await createTestDatabase();
    api = await startRustApi(db);
    alice = await api.as('alice@alpha.test');
    carol = await api.as('carol@alpha.test');
    const tenant = await createTenant(alice, 'merge-tenant');
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
    );
    await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
    p = await seedPortfolio(alice, tenant);
    h = { 'X-Tenant-Id': tenant };
  }, 120_000);

  afterAll(async () => {
    if (branch && token) {
      // Merged or not, the check branch is removed; an unmerged PR is closed by the deletion.
      await fetch(`https://api.github.com/repos/${owner}/${name}/git/refs/heads/${branch}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' },
      });
    }
    await api?.close();
    await db?.drop();
    if (savedShared === undefined) delete process.env.SHARED_SECRET_REFS;
    else process.env.SHARED_SECRET_REFS = savedShared;
  });

  it(
    'merges only after a second person approves, at the approved head',
    { timeout: 180_000 },
    async () => {
      const conn = Connection.parse(
        (
          await alice
            .post(
              `/v1/companies/${p.company}/connections`,
              { displayName: 'GitHub', credentialRef: 'env:GITHUB_TOKEN' },
              h,
            )
            .expect(201)
        ).body,
      );
      await alice.post(`/v1/connections/${conn.id}/verify`, {}, h).expect(200);
      const repo = Repository.parse(
        (
          await alice
            .post(
              `/v1/applications/${p.commerceApp}/repositories`,
              { url: `https://github.com/${owner}/${name}` },
              h,
            )
            .expect(201)
        ).body,
      );
      await alice
        .post(`/v1/repositories/${repo.id}/verify`, { connectionId: conn.id }, h)
        .expect(200);
      const taskId = (
        await alice
          .post(
            `/v1/projects/${p.commerceProject}/tasks`,
            { title: 'Record a merge check', repositoryId: repo.id },
            h,
          )
          .expect(201)
      ).body.id as string;

      // A branch and pull request created through the adapter, as the repository owner.
      const gh = new GitHubRepositoryService(token!);
      const live = await gh.getRepository(owner, name);
      branch = `aicos/merge-check-${randomUUID().slice(0, 8)}`;
      const commit = await gh.commitToNewBranch(
        owner,
        name,
        branch,
        live.headSha,
        'Record an approved merge check',
        [
          {
            path: 'docs/merge-check.md',
            content: `Approved merge check at ${new Date().toISOString()}\n`,
          },
        ],
        { name: 'Venkata Subbarao Gorantla', email: 'gvsrusa@gmail.com' },
      );
      const opened = await gh.openPullRequest(owner, name, {
        head: branch,
        base: live.defaultBranch,
        title: 'Approved merge check',
        body: 'Opened by the AI Company OS live test; merged only through an approved request.',
      });
      // Arrange: the run that would have opened it (superuser), so the PR is tracked for the task.
      const agent = await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       SELECT $1, $2, 'merge-agent', 'M', 'E', 'x', $3, ARRAY['test:scripted'], user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner' RETURNING id`,
        [h['X-Tenant-Id'], p.company, `sha256:${'a'.repeat(64)}`],
      );
      const run = await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4, '{}', '{}', t.created_by, 'succeeded', 'completed_unverified', now() FROM tasks t WHERE t.id = $1 RETURNING id`,
        [taskId, agent.rows[0]!.id, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`],
      );
      const pr = await db.su.query<{ id: string }>(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'open',now()) RETURNING id`,
        [
          h['X-Tenant-Id'],
          p.company,
          repo.id,
          taskId,
          run.rows[0]!.id,
          opened.number,
          opened.url,
          branch,
          commit.sha,
          live.defaultBranch,
          live.headSha,
        ],
      );

      const req = ApprovalRequest.parse(
        (
          await alice
            .post(
              `/v1/companies/${p.company}/approval-requests`,
              {
                action: 'pull_request.merge',
                target: { pullRequestId: pr.rows[0]!.id, headSha: commit.sha },
                reason: 'Live merge check',
              },
              h,
            )
            .expect(201)
        ).body,
      );
      await alice
        .post(
          `/v1/approval-requests/${req.id}/decisions`,
          { decision: 'approve', reason: 'mine' },
          { ...h, 'If-Match': `"${req.version}"` },
        )
        .expect(403);
      expect((await gh.getPullRequest(owner, name, opened.number)).state).toBe('open');
      const approved = ApprovalRequest.parse(
        (
          await carol
            .post(
              `/v1/approval-requests/${req.id}/decisions`,
              { decision: 'approve', reason: 'Reviewed' },
              { ...h, 'If-Match': `"${req.version}"` },
            )
            .expect(200)
        ).body,
      );
      expect(approved.status).toBe('approved');
      const done = ApprovalRequest.parse(
        (
          await alice
            .post(
              `/v1/approval-requests/${req.id}/execute`,
              {},
              { ...h, 'If-Match': `"${approved.version}"` },
            )
            .expect(200)
        ).body,
      );
      expect(done.status).toBe('executed');
      expect(done.execution?.result).toMatchObject({
        merged: true,
        alreadyMerged: false,
        headSha: commit.sha,
      });
      expect(String(done.execution?.result?.mergeCommitSha)).toMatch(/^[0-9a-f]{40}$/);
      expect((await gh.getPullRequest(owner, name, opened.number)).state).toBe('merged');
    },
  );
});

it.skipIf(mergeEnabled)('live gated merge needs GITHUB_TOKEN and AICOS_DEMO_REPO (skipped)', () => {
  expect(mergeEnabled).toBe(false);
});
