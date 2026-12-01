import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, Connection } from '@temporalio/client';
import { AgentRun, ExecutionPolicy, TaskDetail } from '@aicos/contracts';
import { signEnvelope } from '@aicos/agent-runtime';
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
 * M3 exit gate: "Recoverable bounded run with denied-tool and cancellation tests" (PRD §20).
 * Real Temporal, real worker activities and the run-bound worker DB role; the model is scripted
 * so policy, budget and cancellation behaviour is deterministic. Real-model runs and worker-kill
 * recovery are covered in runtime-recovery.test.ts.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
let agentId: string;
let narrowAgentId: string;
let model: ScriptedModel;
const taskQueue = `test-runs-${randomUUID()}`;

async function readyTask(title: string, criteria = ['Name the API to use']): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${p.analyticsProject}/tasks`,
      { title, description: 'Find how to read orders.', acceptanceCriteria: criteria },
      h,
    )
    .expect(201);
  await alice
    .post(
      `/v1/tasks/${t.body.id}/transitions`,
      { to: 'ready', reason: 'scope agreed' },
      { ...h, 'If-Match': '"1"' },
    )
    .expect(200);
  return t.body.id;
}

async function start(taskId: string, agent = agentId) {
  const r = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: agent }, h).expect(202);
  return AgentRun.parse(r.body);
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'runtime-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  // Allow the scripted test route and tight budgets.
  const policy = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  expect(policy.isDefault).toBe(true);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['catalog_search', 'task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 4,
        maxToolCalls: 3,
        maxTotalTokens: 100_000,
        maxDurationSeconds: 120,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'architect',
          name: 'Ada',
          roleTitle: 'Software architect',
          instructions: 'Find existing APIs before proposing new ones.',
          allowedTools: ['catalog_search', 'task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id;
  narrowAgentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'narrow',
          name: 'Nora',
          roleTitle: 'Analyst',
          instructions: 'Answer briefly.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id;
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('bounded agent run (RUN-001..006)', () => {
  it('runs model → authorized tool → final answer; task goes to review, never accepted', async () => {
    model = new ScriptedModel((step, messages) =>
      step === 0
        ? { toolCalls: [call('catalog_search', { query: 'orders' })] }
        : {
            content: `Use the Commerce Orders API. Evidence: ${messages.at(-1)?.content.includes('GET') ? 'catalog lists GET /orders' : 'none'}`,
          },
    );
    const taskId = await readyTask('Pick the orders API');
    const run = await start(taskId);
    expect(run).toMatchObject({
      state: 'queued',
      modelProvider: 'test',
      modelId: 'scripted',
      effectiveTools: ['catalog_search', 'task_details'],
      adapterId: 'pending',
    });
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        h['X-Tenant-Id']!,
        run.id,
        (r) => r.state !== 'queued' && r.state !== 'running',
      ),
    );
    expect(done).toMatchObject({
      state: 'succeeded',
      outcome: 'completed_unverified',
      adapterId: 'scripted-test@1',
    });
    expect(done.output).toContain('catalog lists GET /orders');
    expect(done.usage).toEqual({
      steps: 2,
      toolCalls: 1,
      promptTokens: 200,
      completionTokens: 40,
      // The scripted test route declares no price.
      costMicros: 0,
    });
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    expect(ev.map((e) => e.type)).toEqual([
      'RUN_QUEUED',
      'RUN_STARTED',
      'MODEL_REQUESTED',
      'MODEL_COMPLETED',
      'TOOL_REQUESTED',
      'TOOL_ALLOWED',
      'TOOL_SUCCEEDED',
      'MODEL_REQUESTED',
      'MODEL_COMPLETED',
      'RUN_COMPLETED',
    ]);
    expect(ev.map((e) => e.seq)).toEqual([...ev.map((e) => e.seq)].sort((a, b) => a - b));
    const task = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
    expect(task.task.state).toBe('in_review');
    expect(task.transitions.map((t) => `${t.fromState}>${t.toState}:${t.actorType}`)).toEqual([
      'proposed>ready:human',
      'ready>running:human',
      'running>in_review:agent',
    ]);
    // The tool really read the catalog of this company.
    const toolEvent = ev.find((e) => e.type === 'TOOL_SUCCEEDED')!;
    expect(String(toolEvent.payload.resultPreview)).toContain('Orders API');
  });

  it('only a person accepts; the accept is audited and the task becomes terminal', async () => {
    model = new ScriptedModel(() => ({ content: 'Done.' }));
    const taskId = await readyTask('Small task');
    const run = await start(taskId);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'succeeded');
    const t = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
    await alice
      .post(
        `/v1/tasks/${taskId}/transitions`,
        { to: 'accepted', reason: 'Reviewed output against criteria' },
        { ...h, 'If-Match': `"${t.task.version}"` },
      )
      .expect(200);
    await alice
      .post(
        `/v1/tasks/${taskId}/transitions`,
        { to: 'ready', reason: 'reopen' },
        { ...h, 'If-Match': `"${t.task.version + 1}"` },
      )
      .expect(409);
    const audit = await db.su.query(
      `SELECT actor_type FROM audit_events WHERE resource_id = $1 AND action = 'task.accepted'`,
      [taskId],
    );
    expect(audit.rows).toEqual([{ actor_type: 'human' }]);
  });

  it('refuses a tool the agent is not granted, without executing it (RUN-006, SEC-011)', async () => {
    model = new ScriptedModel((step) =>
      step === 0
        ? {
            toolCalls: [
              call('catalog_search', { query: 'orders' }),
              call('shell_exec', { cmd: 'cat /etc/passwd' }),
            ],
          }
        : { content: 'Finished without those tools.' },
    );
    const taskId = await readyTask('Try forbidden tools');
    const run = await start(taskId, narrowAgentId);
    expect(run.effectiveTools).toEqual(['task_details']);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'succeeded');
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    const rejected = ev.filter((e) => e.type === 'TOOL_REJECTED').map((e) => e.payload.tool);
    expect(rejected).toEqual(['catalog_search', 'shell_exec']);
    expect(ev.some((e) => e.type === 'TOOL_SUCCEEDED')).toBe(false);
  });

  it('stops at the tool-call budget and fails the task (RUN-003)', async () => {
    model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
    const taskId = await readyTask('Loop forever');
    const run = await start(taskId);
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        h['X-Tenant-Id']!,
        run.id,
        (r) => r.state !== 'queued' && r.state !== 'running',
      ),
    );
    expect(done).toMatchObject({
      state: 'failed',
      outcome: 'budget_exhausted',
      failureReason: 'tool-call limit of 3 reached',
    });
    expect(done.usage.toolCalls).toBe(3);
    expect((await events(alice, h['X-Tenant-Id']!, run.id)).at(-1)?.type).toBe('BUDGET_EXHAUSTED');
    expect((await alice.get(`/v1/tasks/${taskId}`, h)).body.task.state).toBe('failed');
  });

  it('stops at the step budget', async () => {
    model = new ScriptedModel(() => ({ content: '', toolCalls: [call('task_details')] }));
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['catalog_search', 'task_details'],
          allowedModelRoutes: ['test:scripted'],
          maxSteps: 2,
          maxToolCalls: 50,
          maxTotalTokens: 100_000,
          maxDurationSeconds: 120,
        },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    const taskId = await readyTask('Many steps');
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        h['X-Tenant-Id']!,
        (await start(taskId)).id,
        (r) => r.state === 'failed',
      ),
    );
    expect(done.failureReason).toBe('step limit of 2 reached');
    expect(done.limits.maxSteps).toBe(2);
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: ['catalog_search', 'task_details'],
          allowedModelRoutes: ['test:scripted'],
          maxSteps: 4,
          maxToolCalls: 3,
          maxTotalTokens: 100_000,
          maxDurationSeconds: 120,
        },
        { ...h, 'If-Match': '"2"' },
      )
      .expect(200);
  });

  it('cancels a running run; the task returns to ready (RUN-004)', async () => {
    model = new ScriptedModel(() => ({ delayMs: 5000, content: 'too late' }));
    const taskId = await readyTask('Slow task');
    const run = await start(taskId);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'running');
    await new Promise((r) => setTimeout(r, 300));
    const c = await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    expect(c.body.cancelRequestedAt).not.toBeNull();
    const done = AgentRun.parse(
      await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'cancelled'),
    );
    expect(done.outcome).toBe('cancelled');
    expect(
      (await events(alice, h['X-Tenant-Id']!, run.id)).some((e) => e.type === 'RUN_CANCELLED'),
    ).toBe(true);
    expect((await alice.get(`/v1/tasks/${taskId}`, h)).body.task.state).toBe('ready');
    await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(409);
  });

  it('rejects starting a run that the policy does not allow, or on a task that is not ready', async () => {
    const taskId = await readyTask('Policy check');
    const ollamaAgent = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'local-llm',
            name: 'Lola',
            roleTitle: 'Engineer',
            instructions: 'x',
            allowedTools: [],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body.id;
    const r = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: ollamaAgent }, h).expect(409);
    expect(r.body.detail).toMatch(/not allowed by the company execution policy/);
    const proposed = (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Not ready' }, h)
        .expect(201)
    ).body.id;
    await alice.post(`/v1/tasks/${proposed}/runs`, { agentId }, h).expect(409);
    expect((await alice.get(`/v1/tasks/${taskId}`, h)).body.task.state).toBe('ready');
  });

  it('a second concurrent run on the same task is refused', async () => {
    model = new ScriptedModel(() => ({ delayMs: 1500, content: 'ok' }));
    const taskId = await readyTask('Single run');
    const run = await start(taskId);
    await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(409);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'succeeded');
  });

  it('a forged work envelope cannot drive a run (ADR-0023)', async () => {
    model = new ScriptedModel(() => ({ content: 'should never run' }));
    const taskId = await readyTask('Forgery target');
    const run = await start(taskId);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'succeeded');
    const victimTask = await readyTask('Victim');
    const victimRun = AgentRun.parse(
      (await alice.post(`/v1/tasks/${victimTask}/runs`, { agentId }, h).expect(202)).body,
    );
    await waitForRun(alice, h['X-Tenant-Id']!, victimRun.id, (r) => r.state === 'succeeded');
    const before = (await events(alice, h['X-Tenant-Id']!, victimRun.id)).length;
    const client = new Client({
      connection: await Connection.connect({ address: '127.0.0.1:7233' }),
      namespace: 'aicos',
    });
    const forged = signEnvelope(
      { runId: victimRun.id, tenantId: h['X-Tenant-Id']!, exp: Math.floor(Date.now() / 1000) + 60 },
      'attacker-key-attacker-key-attacker-key',
    );
    const handle = await client.workflow.start('agentRun', {
      taskQueue,
      workflowId: `forged-${randomUUID()}`,
      args: [forged],
    });
    await expect(handle.result()).rejects.toThrow();
    expect((await events(alice, h['X-Tenant-Id']!, victimRun.id)).length).toBe(before);
    await client.connection.close();
  });
});

describe('runtime authorization', () => {
  it('members cannot manage agents or the policy; auditors cannot start runs', async () => {
    const carol = await api.as('carol@alpha.test');
    await carol.get('/v1/me').expect(200);
    await db.su.query(
      `INSERT INTO memberships (tenant_id, user_id, role) SELECT $1, id, 'auditor' FROM users WHERE display_name = 'Carol Alpha'`,
      [h['X-Tenant-Id']],
    );
    await carol
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'rogue',
          name: 'R',
          roleTitle: 'CEO',
          instructions: 'x',
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(403);
    await carol
      .put(`/v1/companies/${p.company}/execution-policy`, {}, { ...h, 'If-Match': '"3"' })
      .expect(403);
    const taskId = await readyTask('Auditor attempt');
    await carol.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(403);
    await carol.get(`/v1/tasks/${taskId}`, h).expect(200);
  });

  it('another tenant cannot see or act on runs, tasks, agents or the policy', async () => {
    const bob = await api.as('bob@beta.test');
    const beta = await createTenant(bob, 'beta-runtime');
    const taskId = await readyTask('Private task');
    model = new ScriptedModel(() => ({ content: 'private' }));
    const run = await start(taskId);
    await waitForRun(alice, h['X-Tenant-Id']!, run.id, (r) => r.state === 'succeeded');
    for (const hdr of [{ 'X-Tenant-Id': beta }, h]) {
      for (const [m, path, body] of [
        ['get', `/v1/agent-runs/${run.id}`],
        ['get', `/v1/agent-runs/${run.id}/events`],
        ['post', `/v1/agent-runs/${run.id}/cancel`, {}],
        ['get', `/v1/tasks/${taskId}`],
        ['post', `/v1/tasks/${taskId}/runs`, { agentId }],
        ['get', `/v1/agents/${agentId}`],
        ['get', `/v1/companies/${p.company}/agents`],
        ['get', `/v1/companies/${p.company}/execution-policy`],
        ['get', `/v1/projects/${p.analyticsProject}/tasks`],
        ['post', `/v1/projects/${p.analyticsProject}/tasks`, { title: 'x' }],
      ] as const) {
        const r = m === 'get' ? await bob.get(path, hdr) : await bob.post(path, body, hdr);
        expect({ path, status: r.status }).toEqual({ path, status: 404 });
      }
    }
  });
});
