import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import {
  OllamaAdapter,
  OpenAICompatibleAdapter,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0097: an answer the provider cut off at its output limit, or one with neither text nor a
 * tool call, ends the run failed before any of its tools run or anything is published; a
 * tool-only answer and a final explanation without changes stay valid. Real PostgreSQL, Keycloak
 * tokens, Temporal, the run-bound worker and (for pool runs) the real HTTPS pool job loop with
 * the pool activities in-process. Providers are the real OpenAI-compatible and Ollama adapters
 * over a scripted HTTP body, or a scripted adapter; every model call and tool call is counted.
 */
let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const taskQueue = `test-incomplete-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
let standIn: RepoStandIn | null = null;
let repoId = '';

/** The adapter each route resolves to for the current test (platform and pool alike). */
let current: ModelAdapter = new ScriptedModel(() => ({ content: 'unused' }));
const calls = { n: 0 };

/** A scripted adapter that reports a provider completion reason. */
class Finishing extends ScriptedModel {
  constructor(private readonly steps: (n: number) => Partial<ModelResponse>) {
    super(() => ({}));
  }
  override async chat(_req: ModelRequest): Promise<ModelResponse> {
    const n = this.calls++;
    calls.n += 1;
    const r = this.steps(n);
    return {
      content: r.content ?? '',
      toolCalls: r.toolCalls ?? [],
      promptTokens: r.promptTokens ?? 100,
      completionTokens: r.completionTokens ?? 20,
      durationMs: 1,
      ...(r.finishReason ? { finishReason: r.finishReason } : {}),
    };
  }
}
/** A real adapter answering scripted provider bodies, one per call. */
const body = (bodies: unknown[]) =>
  (async () => {
    const b = bodies[Math.min(calls.n, bodies.length - 1)];
    calls.n += 1;
    return new Response(JSON.stringify(b), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
const free = { promptPer1kMicros: 0, completionPer1kMicros: 0 };

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const TERMINAL = ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED'];
const count = (rows: { type: string }[], type: string) =>
  rows.filter((e) => e.type === type).length;
const taskState = async (taskId: string) =>
  (await q<{ state: string }>('SELECT state FROM tasks WHERE id = $1', [taskId]))[0]!.state;
const toReview = async (taskId: string) =>
  (
    await q(`SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_state = 'in_review'`, [
      taskId,
    ])
  ).length;
const finished = (id: string, timeoutMs = 90_000) =>
  waitForRun(
    alice,
    tenant,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    timeoutMs,
  ).then((r) => AgentRun.parse(r));

async function readyTask(title: string, repositoryId?: string) {
  const t = (
    await alice
      .post(
        `/v1/projects/${repositoryId ? p.commerceProject : p.analyticsProject}/tasks`,
        {
          title,
          description: 'Do it.',
          acceptanceCriteria: ['Done'],
          ...(repositoryId ? { repositoryId } : {}),
        },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(
      `/v1/tasks/${t.id}/transitions`,
      { to: 'ready', reason: 'go' },
      { ...h, 'If-Match': `"${t.version}"` },
    )
    .expect(200);
  return t.id as string;
}
async function agent(slug: string, tools: string[], workerPoolId: string | null = null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: tools,
          modelRoutes: ['test:primary'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function run(agentId: string, taskId: string) {
  calls.n = 0;
  const r = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return finished(r.id);
}

/** GitHub stand-in: every call goes to the fixture repository. */
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            if (!standIn) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = standIn.service(token) as unknown as Record<
              string,
              (...a: unknown[]) => unknown
            >;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

/** Everything an incomplete answer must not have caused (ADR-0097). */
async function assertStopped(
  r: AgentRun,
  taskId: string,
  expected: { steps: number; toolsBefore: number; kind: 'truncated' | 'empty' },
) {
  expect(r.state).toBe('failed');
  expect(r.outcome).toBe('failed');
  expect(r.failureReason).toMatch(/^incomplete_model_answer: /);
  const ev = await eventsOf(r.id);
  const terminal = ev.filter((e) => TERMINAL.includes(e.type));
  expect(terminal).toHaveLength(1);
  expect(terminal[0]!.type).toBe('RUN_FAILED');
  expect(terminal[0]!.payload).toMatchObject({ incompleteAnswer: expected.kind });
  // Measured usage of every step, the incomplete one included, is recorded.
  expect(r.usage).toMatchObject({
    steps: expected.steps,
    promptTokens: 100 * expected.steps,
    completionTokens: 20 * expected.steps,
    toolCalls: expected.toolsBefore,
  });
  expect(count(ev, 'MODEL_COMPLETED')).toBe(expected.steps);
  // No tool of the incomplete answer was even requested.
  expect(count(ev, 'TOOL_REQUESTED')).toBe(expected.toolsBefore);
  expect(count(ev, 'PR_OPENED')).toBe(0);
  const pubs = await q(
    `SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'publication'`,
    [r.id],
  );
  expect(pubs).toHaveLength(0);
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toHaveLength(0);
  // No review item: the task failed, it never went to review.
  expect(await taskState(taskId)).toBe('failed');
  expect(await toReview(taskId)).toBe(0);
  expect(calls.n).toBe(expected.steps);
  return ev;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  worker = await startTestWorker(db, taskQueue, () => current, { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'incomplete-answers');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_write', 'workspace_read'],
        allowedModelRoutes: ['test:primary'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  // A coding repository behind the stand-in (platform and pool resolve the same reference).
  const ref = `env:${tenantSecretPrefix(tenant)}INCOMPLETE_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  const connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [connection],
  );
  repoId = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/partial' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repoId, connection],
  );
  standIn = repoStandIn('acme', 'partial', { 'README.md': '# partial\n' });
}, 120_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  standIn?.remove();
  await db?.drop();
});

describe('platform runs', () => {
  it('a reply cut off at the output limit after a workspace write publishes nothing', async () => {
    // The real OpenAI-compatible adapter: a tool call, then text with finish_reason "length".
    current = new OpenAICompatibleAdapter(
      'partial-model',
      'http://127.0.0.1:1/v1',
      free,
      undefined,
      body([
        {
          id: 'chatcmpl-a',
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'w1',
                    function: {
                      name: 'workspace_write',
                      arguments: JSON.stringify({ path: 'src/a.txt', content: 'half' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        },
        {
          id: 'chatcmpl-b',
          choices: [{ finish_reason: 'length', message: { content: 'I changed a.txt and the' } }],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        },
      ]),
    );
    const coder = await agent('cut-coder', ['workspace_write', 'workspace_read']);
    const taskId = await readyTask('Cut off after a write', repoId);
    const r = await run(coder, taskId);
    const ev = await assertStopped(r, taskId, { steps: 2, toolsBefore: 1, kind: 'truncated' });
    expect(r.failureReason).toMatch(/output limit .*"length"/);
    // The earlier write stays as recorded evidence; nothing reached the repository.
    expect(
      ev.find((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write'),
    ).toBeDefined();
    expect(
      ev.filter((e) => e.type === 'MODEL_COMPLETED').map((e) => e.payload.finishReason),
    ).toEqual(['tool_calls', 'length']);
    expect(standIn!.pulls).toEqual([]);
    expect(standIn!.commits).toEqual([]);
    expect(r.output).toBeNull();
  });

  it('a tool call cut off at the output limit is never executed', async () => {
    current = new OpenAICompatibleAdapter(
      'partial-model',
      'http://127.0.0.1:1/v1',
      free,
      undefined,
      body([
        {
          choices: [
            {
              finish_reason: 'length',
              message: {
                content: '',
                tool_calls: [
                  { id: 't1', function: { name: 'task_details', arguments: '{"taskId": "12' } },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 20 },
        },
      ]),
    );
    const a = await agent('cut-tool', ['task_details']);
    const taskId = await readyTask('Truncated tool call');
    const r = await run(a, taskId);
    await assertStopped(r, taskId, { steps: 1, toolsBefore: 0, kind: 'truncated' });
    expect(r.failureReason).toMatch(/in the middle of a tool call/);
    expect(await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1', [r.id])).toEqual(
      [],
    );
  });

  it('a reasoning-only reply (stripped to nothing) is not a final answer', async () => {
    // The real Ollama adapter: the reply is only a reasoning block, so its text is empty.
    current = new OllamaAdapter(
      'qwen3:4b',
      'http://127.0.0.1:1',
      body([
        {
          message: { content: '<think>I should look at the task first…</think>\n' },
          done_reason: 'stop',
          prompt_eval_count: 100,
          eval_count: 20,
        },
      ]),
    );
    const a = await agent('thinker', ['task_details']);
    const taskId = await readyTask('Only reasoning');
    const r = await run(a, taskId);
    await assertStopped(r, taskId, { steps: 1, toolsBefore: 0, kind: 'empty' });
    expect(r.failureReason).toMatch(/neither an answer nor a tool call \(finish reason "stop"\)/);
    expect(r.failureReason).not.toMatch(/returned no text/);
  });

  it('a tool-only reply continues and the run completes', async () => {
    current = new Finishing((n) =>
      n === 0
        ? { toolCalls: [call('task_details')], finishReason: 'tool_calls' }
        : { content: 'Read the task; nothing else to do.', finishReason: 'stop' },
    );
    const a = await agent('tool-only', ['task_details']);
    const taskId = await readyTask('Tool only');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.outcome).toBe('completed_unverified');
    const ev = await eventsOf(r.id);
    expect(count(ev, 'TOOL_SUCCEEDED')).toBe(1);
    expect(await taskState(taskId)).toBe('in_review');
  });

  it('a meaningful explanation without file changes is still a valid review outcome', async () => {
    current = new Finishing(() => ({
      content: 'The README already says this; no change is needed.',
      finishReason: 'stop',
    }));
    const coder = await agent('no-change-coder', ['workspace_write', 'workspace_read']);
    const taskId = await readyTask('Nothing to change', repoId);
    const r = await run(coder, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.output).toContain('no change is needed');
    expect(r.output).toContain('No files were changed, so no pull request was opened.');
    expect(await taskState(taskId)).toBe('in_review');
    expect(standIn!.pulls).toEqual([]);
  });
});

describe('private pool runs', () => {
  let poolId = '';
  beforeAll(async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Incomplete pool' }, h)
          .expect(201)
      ).body,
    );
    poolId = pool.id;
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
      .set('Authorization', `Bearer ${pool.token!}`)
      .expect(200);
    const client = createPoolClient({
      apiUrl,
      token: pool.token!,
      version: 'test-pool/1',
      activities: createPoolActivities({
        tenantId: tenant,
        modelFor: () => current,
        log: pino({ level: 'silent' }),
        repoFor,
      }),
      log: pino({ level: 'silent' }),
      concurrency: 1,
      waitSeconds: 2,
    });
    const running = client.run();
    stops.push(async () => {
      client.stop();
      await running;
    });
  });

  it('a reply cut off after a workspace write on the pool publishes nothing', async () => {
    current = new Finishing((n) =>
      n === 0
        ? {
            toolCalls: [call('workspace_write', { path: 'pool.txt', content: 'half' })],
            finishReason: 'tool_calls',
          }
        : { content: 'Wrote pool.txt and then', finishReason: 'length' },
    );
    const coder = await agent('pool-cut-coder', ['workspace_write', 'workspace_read'], poolId);
    const taskId = await readyTask('Pool cut off', repoId);
    const r = await run(coder, taskId);
    const ev = await assertStopped(r, taskId, { steps: 2, toolsBefore: 1, kind: 'truncated' });
    expect(ev.filter((e) => e.type === 'MODEL_COMPLETED').map((e) => e.payload)).toEqual([
      expect.objectContaining({ workerPool: true, finishReason: 'tool_calls' }),
      expect.objectContaining({ workerPool: true, finishReason: 'length' }),
    ]);
    // The pool did the write, and was never asked to publish.
    const jobs = await q<{ kind: string }>(
      'SELECT kind FROM pool_jobs WHERE run_id = $1 ORDER BY created_at',
      [r.id],
    );
    expect(jobs.map((j) => j.kind)).toEqual([
      'prepare_workspace',
      'model_step',
      'workspace_tool',
      'model_step',
    ]);
    expect(standIn!.commits).toEqual([]);
  });

  it('a reasoning-only reply on the pool fails the run; a tool-only reply continues', async () => {
    current = new OllamaAdapter(
      'qwen3:4b',
      'http://127.0.0.1:1',
      body([
        { message: { content: '<think>hmm</think>' }, prompt_eval_count: 100, eval_count: 20 },
      ]),
    );
    const a = await agent('pool-thinker', ['task_details'], poolId);
    const t1 = await readyTask('Pool reasoning only');
    const r1 = await run(a, t1);
    await assertStopped(r1, t1, { steps: 1, toolsBefore: 0, kind: 'empty' });

    current = new Finishing((n) =>
      n === 0
        ? { toolCalls: [call('task_details')], finishReason: 'tool_calls' }
        : { content: 'Done.', finishReason: 'stop' },
    );
    const t2 = await readyTask('Pool tool only');
    const r2 = await run(a, t2);
    expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
    expect(await taskState(t2)).toBe('in_review');
  });
});
