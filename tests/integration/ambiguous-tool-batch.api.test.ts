import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import {
  OpenAICompatibleAdapter,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0184: tool calls of one model response must each have their own call ID. A batch in which
 * two calls share one is refused as a whole after the step's usage is recorded and before its
 * first tool, approval or publication, on the platform worker and on a private pool alike; the
 * failure records the offending call positions (never the IDs or arguments). A generated ID never
 * takes an explicit one; identical tool names with distinct IDs and an ID reused in a later turn
 * run as before. Histories recorded before the check replay unchanged. Real PostgreSQL, Keycloak
 * tokens, Temporal, the real OpenAI-compatible adapter over scripted HTTP bodies and (for pool
 * runs) the real HTTPS pool job loop.
 */
let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const taskQueue = `test-call-ids-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
let standIn: RepoStandIn | null = null;
let repoId = '';

let current: ModelAdapter = new ScriptedModel(() => ({ content: 'unused' }));
const calls = { n: 0 };
/** Every provider request body, in order. */
let sent: { messages: { role: string; tool_call_id?: string }[] }[] = [];

/** A scripted adapter returning exactly the tool calls given (IDs as they are). */
class Answering extends ScriptedModel {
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
      promptTokens: 100,
      completionTokens: 20,
      durationMs: 1,
    };
  }
}
/** The real OpenAI-compatible adapter answering scripted provider bodies, one per call. */
const provider = (bodies: unknown[]) =>
  new OpenAICompatibleAdapter(
    'ids-model',
    'http://127.0.0.1:1/v1',
    { promptPer1kMicros: 0, completionPer1kMicros: 0 },
    undefined,
    (async (_url: unknown, init: { body?: unknown }) => {
      sent.push(JSON.parse(String(init.body)) as (typeof sent)[number]);
      const b = bodies[Math.min(calls.n, bodies.length - 1)];
      calls.n += 1;
      return new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  );
const usage = { prompt_tokens: 100, completion_tokens: 20 };
const answer = (toolCalls: unknown[]) => ({
  choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: toolCalls } }],
  usage,
});
const done = (text: string) => ({
  choices: [{ finish_reason: 'stop', message: { content: text } }],
  usage,
});
const fn = (name: string, args: Record<string, unknown> = {}) => ({
  function: { name, arguments: JSON.stringify(args) },
});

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
  (await q<{ state: string }>('SELECT state FROM tasks WHERE id = $1', [taskId]))[0]?.state;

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
  sent = [];
  const r = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      r.id,
      (x) => x.state !== 'queued' && x.state !== 'running',
      90_000,
    ),
  );
}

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
            const f = svc[prop as string];
            if (!f) throw new Error(`no stand-in for ${String(prop)}`);
            return f(owner, name, ...rest);
          },
  });

const REASON_2 =
  "ambiguous_tool_batch: the model's answer gave more than one of its 2 tool calls the same call ID (calls 1 and 2), so their results could not be told apart; none of its tool calls ran and nothing was published";

/** Everything an ambiguous batch must not have caused (ADR-0184), and the one outcome it has. */
async function assertRefused(
  r: AgentRun,
  taskId: string,
  expected: { reason: string; calls: number; positions: number[][]; secret: string },
) {
  expect(r.state).toBe('failed');
  expect(r.outcome).toBe('failed');
  expect(r.failureReason).toBe(expected.reason);
  const ev = await eventsOf(r.id);
  const terminal = ev.filter((e) => TERMINAL.includes(e.type));
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.type).toBe('RUN_FAILED');
  expect(terminal[0]?.payload.ambiguousToolCalls).toEqual({
    calls: expected.calls,
    positions: expected.positions,
  });
  // Neither the shared ID nor any argument is in the failure record.
  expect(JSON.stringify(terminal[0]?.payload)).not.toContain(expected.secret);
  expect(JSON.stringify(terminal[0]?.payload)).not.toContain('dup-id');
  // The step's usage was recorded exactly once.
  expect(r.usage).toMatchObject({
    steps: 1,
    promptTokens: 100,
    completionTokens: 20,
    toolCalls: 0,
  });
  expect(count(ev, 'MODEL_COMPLETED')).toBe(1);
  expect(calls.n).toBe(1);
  // No tool was requested, no effect authorized or approval asked, nothing published.
  expect(count(ev, 'TOOL_REQUESTED')).toBe(0);
  expect(count(ev, 'TOOL_SUCCEEDED')).toBe(0);
  expect(await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1', [r.id])).toEqual([]);
  expect(await q('SELECT 1 FROM approval_requests WHERE run_id = $1', [r.id])).toEqual([]);
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toEqual([]);
  expect(count(ev, 'PR_OPENED')).toBe(0);
  expect(standIn?.pulls ?? []).toEqual([]);
  expect(standIn?.commits ?? []).toEqual([]);
  expect(await taskState(taskId)).toBe('failed');
  return ev;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  worker = await startTestWorker(db, taskQueue, () => current, { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'call-ids');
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
  const ref = `env:${tenantSecretPrefix(tenant)}IDS_GH_TOKEN`;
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
        { url: 'https://github.com/acme/call-ids' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repoId, connection],
  );
  standIn = repoStandIn('acme', 'call-ids', { 'README.md': '# ids\n' });
}, 120_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  standIn?.remove();
  await db?.drop();
});

describe('platform runs', () => {
  it('two writes with the same explicit ID: no write, approval or publication; usage once', async () => {
    current = provider([
      answer([
        { id: 'dup-id', ...fn('workspace_write', { path: 'a.txt', content: 'secret-one' }) },
        { id: 'dup-id', ...fn('workspace_write', { path: 'b.txt', content: 'secret-two' }) },
      ]),
      done('unreachable'),
    ]);
    const coder = await agent('ids-coder', ['workspace_write', 'workspace_read']);
    const taskId = await readyTask('Duplicate write IDs', repoId);
    const r = await run(coder, taskId);
    await assertRefused(r, taskId, {
      reason: REASON_2,
      calls: 2,
      positions: [[1, 2]],
      secret: 'secret-',
    });
    expect(r.output).toBeNull();
    // The run inspector names the positions in its outcome evidence (the terminal event).
    const ev = (await alice.get(`/v1/agent-runs/${r.id}/evidence`, h).expect(200)).body as {
      terminal: { event: { payload: Record<string, unknown> } } | null;
    };
    expect(ev.terminal?.event.payload).toMatchObject({
      reason: REASON_2,
      ambiguousToolCalls: { calls: 2, positions: [[1, 2]] },
    });
  });

  it('several duplicate groups are named by position', async () => {
    current = provider([
      answer([
        { id: 'k', ...fn('task_details') },
        { id: 'dup-id', ...fn('task_details') },
        { id: 'k', ...fn('task_details') },
        { id: 'dup-id', ...fn('task_details') },
      ]),
    ]);
    const a = await agent('ids-groups', ['task_details']);
    const taskId = await readyTask('Two duplicate groups');
    const r = await run(a, taskId);
    await assertRefused(r, taskId, {
      reason:
        "ambiguous_tool_batch: the model's answer gave more than one of its 4 tool calls the same call ID (calls 1 and 3; calls 2 and 4), so their results could not be told apart; none of its tool calls ran and nothing was published",
      calls: 4,
      positions: [
        [1, 3],
        [2, 4],
      ],
      secret: '"k"',
    });
  });

  it('a missing ID never takes an explicit one: both calls run and pair with their results', async () => {
    current = provider([
      answer([{ id: 'call_1', ...fn('task_details') }, fn('task_details')]),
      done('Read it twice.'),
    ]);
    const a = await agent('ids-generated', ['task_details']);
    const taskId = await readyTask('Generated ID collision');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(count(await eventsOf(r.id), 'TOOL_SUCCEEDED')).toBe(2);
    const results = (sent[1]?.messages ?? []).filter((m) => m.role === 'tool');
    expect(results.map((m) => m.tool_call_id)).toEqual(['call_1', 'call_1_1']);
  });

  it('identical tool names with distinct IDs run as before', async () => {
    current = provider([
      answer([
        { id: 'a', ...fn('task_details') },
        { id: 'b', ...fn('task_details') },
      ]),
      done('Done.'),
    ]);
    const a = await agent('ids-distinct', ['task_details']);
    const taskId = await readyTask('Distinct IDs');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.usage).toMatchObject({ steps: 2, toolCalls: 2 });
    expect(await taskState(taskId)).toBe('in_review');
  });

  it('an ID reused in a later turn is not ambiguous', async () => {
    current = provider([
      answer([{ id: 'x', ...fn('task_details') }]),
      answer([{ id: 'x', ...fn('task_details') }]),
      done('Done twice.'),
    ]);
    const a = await agent('ids-reuse', ['task_details']);
    const taskId = await readyTask('Reused ID');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.usage).toMatchObject({ steps: 3, toolCalls: 2 });
  });
});

describe('private pool runs', () => {
  let poolId = '';
  beforeAll(async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Ids pool' }, h)
          .expect(201)
      ).body,
    );
    poolId = pool.id;
    const token = pool.token ?? '';
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const client = createPoolClient({
      apiUrl,
      token,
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

  it('two pool writes with one ID: no workspace job, no publication; usage once', async () => {
    current = new Answering(() => ({
      toolCalls: [
        {
          id: 'dup-id',
          name: 'workspace_write',
          arguments: { path: 'p.txt', content: 'secret-1' },
        },
        {
          id: 'dup-id',
          name: 'workspace_write',
          arguments: { path: 'q.txt', content: 'secret-2' },
        },
      ],
    }));
    const coder = await agent('pool-ids-coder', ['workspace_write', 'workspace_read'], poolId);
    const taskId = await readyTask('Pool duplicate IDs', repoId);
    const r = await run(coder, taskId);
    const ev = await assertRefused(r, taskId, {
      reason: REASON_2,
      calls: 2,
      positions: [[1, 2]],
      secret: 'secret-',
    });
    expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload).toMatchObject({
      workerPool: true,
    });
    const jobs = await q<{ kind: string }>(
      'SELECT kind FROM pool_jobs WHERE run_id = $1 ORDER BY created_at',
      [r.id],
    );
    expect(jobs.map((j) => j.kind)).toEqual(['prepare_workspace', 'model_step']);
  });

  it('distinct IDs on the pool still run', async () => {
    current = new Answering((n) =>
      n === 0
        ? {
            toolCalls: [
              { id: 'a', name: 'task_details', arguments: {} },
              { id: 'b', name: 'task_details', arguments: {} },
            ],
          }
        : { content: 'Done.' },
    );
    const a = await agent('pool-ids-distinct', ['task_details'], poolId);
    const taskId = await readyTask('Pool distinct IDs');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.usage).toMatchObject({ steps: 2, toolCalls: 2 });
  });
});

describe('workflow replay (ADR-0184)', () => {
  it('a history recorded before the check (a duplicate-ID batch that ran) replays unchanged', async () => {
    const file = fileURLToPath(
      new URL('../fixtures/histories/agent-run-pre-unique-call-ids.json', import.meta.url),
    );
    const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    await Worker.runReplayHistory({ workflowsPath }, history, 'agent-run-pre-unique-call-ids');
  });

  it('the histories recorded here replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(7);
    const histories = await Promise.all(
      runs.map(async ({ id }) => ({
        workflowId: `agent-run-${id}`,
        history: await fetchHistory(`agent-run-${id}`),
      })),
    );
    let replayed = 0;
    for await (const r of Worker.runReplayHistories({ workflowsPath }, histories)) {
      expect(r.error, r.workflowId).toBeUndefined();
      replayed += 1;
    }
    expect(replayed).toBe(runs.length);
  });
});
