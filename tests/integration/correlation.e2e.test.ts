import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { githubTransport } from '../support/github-transport.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ApprovalRequest, InvitationCreated } from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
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
 * NFR-011: one X-Request-Id follows a request end to end. A person starts a run with it; the
 * run (ScriptedModel on the real worker) asks for a pull-request merge (ADR-0033); people approve
 * and execute it through the API against a local GitHub stand-in (the real adapter over HTTP).
 * The same id is on the run, its queued event, the task transitions, the audit and outbox events
 * of the API and of the agent, the approval request, and the execution evidence.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let model: ScriptedModel;
let alice: ApiClient; // owner, starts the run and executes
let carol: ApiClient; // admin, approves
let p: Portfolio;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `correlation-${randomUUID()}`;
const HEAD = 'a'.repeat(40);
const merges: string[] = [];
let gh: Server;

let transport: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  gh = createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', () => {
      const path = (req.url ?? '').split('?')[0];
      const merged = merges.length > 0;
      if (req.method === 'GET' && path === '/repos/acme/orders/pulls/1')
        return reply(200, {
          number: 1,
          html_url: 'https://github.com/acme/orders/pull/1',
          state: merged ? 'closed' : 'open',
          merged_at: merged ? new Date().toISOString() : null,
          head: { ref: 'feature-1', sha: HEAD },
          base: { ref: 'main' },
        });
      if (req.method === 'PUT' && path === '/repos/acme/orders/pulls/1/merge') {
        merges.push(HEAD);
        return reply(200, { sha: 'b'.repeat(40), merged: true, message: 'merged' });
      }
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => gh.listen(0, '127.0.0.1', r));
  db = await createTestDatabase();
  transport = await githubTransport((req, res) => {
    gh!.emit('request', req, res);
  });
  api = await startRustApi(db, {
    taskQueue,
    env: transport.env,
  });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  const tenant = await createTenant(alice, 'correlation-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  ids.secretVar = ref.slice(4);
  process.env[ids.secretVar] = 'test-only-token';
  await api.restart();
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
  // Arrange (superuser): an earlier, finished run of the task opened pull request #1.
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
  ids.pr = (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,1,'https://github.com/acme/orders/pull/1','feature-1',$6,'main',$7,'open',now()) RETURNING id`,
      [p.tenant, p.company, ids.repo, ids.task, ids.priorRun, HEAD, 'f'.repeat(40)],
    )
  ).rows[0]!.id;
}, 180_000);

afterAll(async () => {
  await transport?.close();
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await new Promise((r) => gh?.close(r));
  if (ids.secretVar) Reflect.deleteProperty(process.env, ids.secretVar);
});

describe('one correlation id end to end (NFR-011)', () => {
  it(
    'follows request → task → run → agent approval request → execution evidence',
    { timeout: 150_000 },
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
          { ...h, 'If-Match': '"0"' },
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
        .post(
          `/v1/tasks/${ids.task}/transitions`,
          { to: 'ready', reason: 'go' },
          { ...h, 'If-Match': `"${task.version}"` },
        )
        .expect(200);
      model = new ScriptedModel((step) =>
        step === 0
          ? {
              toolCalls: [
                call('request_pull_request_merge', {
                  pullRequestNumber: 1,
                  reason: 'Reviewed and green.',
                }),
              ],
            }
          : { content: 'Asked for the merge of #1.' },
      );

      // The one request: a person starts the run, carrying their X-Request-Id.
      const R = randomUUID();
      const started = await alice
        .post(`/v1/tasks/${ids.task}/runs`, { agentId }, { ...h, 'X-Request-Id': R })
        .expect(202);
      expect(started.headers['x-request-id']).toBe(R);
      const run = AgentRun.parse(started.body);
      expect(run.correlationId).toBe(R);
      const done = AgentRun.parse(
        await waitForRun(
          alice,
          p.tenant,
          run.id,
          (x) => !['queued', 'running'].includes(x.state),
          120_000,
        ),
      );
      expect(done.state).toBe('succeeded');
      expect(done.correlationId).toBe(R);

      // Run and run events.
      const ev = await events(alice, p.tenant, run.id);
      expect(ev.find((e) => e.type === 'RUN_QUEUED')!.payload.correlationId).toBe(R);
      const ok = ev.find(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'request_pull_request_merge',
      );
      const reqId = ok!.payload.approvalRequestId as string;
      expect(
        (await db.su.query(`SELECT correlation_id FROM agent_runs WHERE id = $1`, [run.id])).rows,
      ).toEqual([{ correlation_id: R }]);

      // Task transitions by the person (ready → running) and by the agent (running → in_review).
      const tt = await db.su.query(
        `SELECT from_state, to_state, actor_type, correlation_id FROM task_transitions WHERE run_id = $1 ORDER BY created_at`,
        [run.id],
      );
      expect(tt.rows).toEqual([
        { from_state: 'ready', to_state: 'running', actor_type: 'human', correlation_id: R },
        { from_state: 'running', to_state: 'in_review', actor_type: 'agent', correlation_id: R },
      ]);

      // The approval request the worker created carries the run's id.
      const pending = ApprovalRequest.parse(
        (await carol.get(`/v1/approval-requests/${reqId}`, h).expect(200)).body,
      );
      expect(pending).toMatchObject({ status: 'pending', runId: run.id, correlationId: R });
      const outbox = await db.su.query(
        `SELECT payload->>'correlationId' AS c FROM outbox_events WHERE event_type = 'ApprovalRequested' AND aggregate_id = $1`,
        [reqId],
      );
      expect(outbox.rows).toEqual([{ c: R }]);

      // People decide and execute in their own requests.
      const D = randomUUID();
      await carol
        .post(
          `/v1/approval-requests/${reqId}/decisions`,
          { decision: 'approve', reason: 'ok' },
          { ...h, 'If-Match': `"${pending.version}"`, 'X-Request-Id': D },
        )
        .expect(200);
      const approved = ApprovalRequest.parse(
        (await alice.get(`/v1/approval-requests/${reqId}`, h).expect(200)).body,
      );
      const E = randomUUID();
      const executed = ApprovalRequest.parse(
        (
          await alice
            .post(
              `/v1/approval-requests/${reqId}/execute`,
              {},
              { ...h, 'If-Match': `"${approved.version}"`, 'X-Request-Id': E },
            )
            .expect(200)
        ).body,
      );
      expect(executed.status).toBe('executed');
      expect(executed.correlationId).toBe(R);
      expect(merges).toEqual([HEAD]);

      // Execution evidence names the originating request and the executing one.
      const evidence = await db.su.query(
        `SELECT summary FROM evidence_records WHERE subject_type = 'approval_request' AND subject_id = $1`,
        [reqId],
      );
      expect(evidence.rows).toHaveLength(1);
      expect(evidence.rows[0].summary).toMatchObject({
        correlationId: R,
        executionCorrelationId: E,
      });

      // Audit: everything the start request and the agent did is under R.
      const audit = await db.su.query<{ action: string; actor_type: string }>(
        `SELECT action, actor_type FROM audit_events WHERE correlation_id = $1 ORDER BY created_at, action`,
        [R],
      );
      expect(audit.rows).toEqual(
        expect.arrayContaining([
          { action: 'agent_run.queued', actor_type: 'human' },
          { action: 'approval_request.created', actor_type: 'agent' },
          { action: 'agent_run.finished', actor_type: 'agent' },
        ]),
      );
      // The decision and the execution are audited under their own requests, and the execution
      // names the request it carried out.
      const decided = await db.su.query(
        `SELECT action FROM audit_events WHERE correlation_id = $1`,
        [D],
      );
      expect(decided.rows.map((r) => r.action)).toContain('approval_request.approved');
      const exec = await db.su.query(
        `SELECT event_metadata->>'originCorrelationId' AS origin FROM audit_events WHERE correlation_id = $1 AND action = 'approval_request.executed'`,
        [E],
      );
      expect(exec.rows).toEqual([{ origin: R }]);
    },
  );

  it('binds an agent request to its run’s correlation id, whatever the inserter sends', async () => {
    const run = await db.su.query<{ id: string; correlation_id: string | null }>(
      `SELECT id, correlation_id FROM agent_runs WHERE correlation_id IS NOT NULL LIMIT 1`,
    );
    const r = run.rows[0]!;
    const row = await db.su.query<{ correlation_id: string }>(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id)
       SELECT a.tenant_id, a.company_id, 'pull_request.merge', '{"probe":1}', 'sha256:' || repeat('9', 64), 'agent', a.agent_id, a.id, 'probe', 0, 1, 'admin', now() + interval '1 hour', $2
         FROM agent_runs a WHERE a.id = $1 RETURNING correlation_id`,
      [r.id, randomUUID()],
    );
    expect(row.rows[0]!.correlation_id).toBe(r.correlation_id);
  });

  it('a malformed X-Request-Id is replaced, never recorded', async () => {
    const res = await alice.get(`/v1/tasks/${ids.task}`, { ...h, 'X-Request-Id': 'not-a-uuid' });
    expect(res.status).toBe(200);
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['x-request-id']).not.toBe('not-a-uuid');
  });
});
