import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, Objective, Project, WorkerPoolIssued } from '@aicos/contracts';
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
 * ADR-0113: a provider answer explicitly marked `finish_reason: "content_filter"` ends a task run
 * failed before any of its tool calls runs or anything is published, and a planner answer marked
 * so is never offered as a plan, even when text, a syntactically valid tool call or valid plan
 * JSON survived the filter. Normal `stop`, valid `tool_calls` and a compatible provider that
 * omits the reason keep working. Real PostgreSQL, Keycloak tokens, Temporal, the run-bound
 * worker, the real OpenAI-compatible adapter over scripted HTTP bodies and (for pool runs) the
 * real HTTPS pool job loop with the pool activities in-process.
 */
let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let worker: TestWorker;
let temporal: Client;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const taskQueue = `test-content-filter-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
let standIn: RepoStandIn | null = null;
let repoId = '';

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
/** The real OpenAI-compatible adapter answering scripted provider bodies, one per call. */
const provider = (bodies: unknown[]) =>
  new OpenAICompatibleAdapter(
    'filtered-model',
    'http://127.0.0.1:1/v1',
    { promptPer1kMicros: 0, completionPer1kMicros: 0 },
    undefined,
    (async () => {
      const b = bodies[Math.min(calls.n, bodies.length - 1)];
      calls.n += 1;
      return new Response(JSON.stringify(b), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  );
const usage = { prompt_tokens: 100, completion_tokens: 20 };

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
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

/** Everything a filtered answer must not have caused (ADR-0113), and the one outcome it has. */
async function assertFiltered(
  r: AgentRun,
  taskId: string,
  expected: { steps: number; toolsBefore: number; withTools: boolean },
) {
  expect(r.state).toBe('failed');
  expect(r.outcome).toBe('failed');
  expect(r.failureReason).toBe(
    expected.withTools
      ? 'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); none of its tool calls ran and nothing was published'
      : 'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); nothing was published',
  );
  const ev = await eventsOf(r.id);
  const terminal = ev.filter((e) => TERMINAL.includes(e.type));
  expect(terminal).toHaveLength(1);
  expect(terminal[0]!.type).toBe('RUN_FAILED');
  expect(terminal[0]!.payload).toMatchObject({
    incompleteAnswer: 'filtered',
    finishReason: 'content_filter',
  });
  // Measured usage of every step, the filtered one included, is recorded.
  expect(r.usage).toMatchObject({
    steps: expected.steps,
    promptTokens: 100 * expected.steps,
    completionTokens: 20 * expected.steps,
    toolCalls: expected.toolsBefore,
  });
  expect(count(ev, 'MODEL_COMPLETED')).toBe(expected.steps);
  expect(ev.filter((e) => e.type === 'MODEL_COMPLETED').at(-1)!.payload.finishReason).toBe(
    'content_filter',
  );
  // No tool of the filtered answer was even requested; nothing was published.
  expect(count(ev, 'TOOL_REQUESTED')).toBe(expected.toolsBefore);
  expect(count(ev, 'PR_OPENED')).toBe(0);
  expect(
    await q(`SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'publication'`, [
      r.id,
    ]),
  ).toHaveLength(0);
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toHaveLength(0);
  expect(await taskState(taskId)).toBe('failed');
  expect(calls.n).toBe(expected.steps);
  return ev;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  worker = await startTestWorker(db, taskQueue, () => current, { repoFor });
  const tc = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  temporal = new Client({ connection: tc, namespace: 'aicos' });
  stops.push(() => tc.close());
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'content-filter');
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
  const ref = `env:${tenantSecretPrefix(tenant)}FILTER_GH_TOKEN`;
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
        { url: 'https://github.com/acme/filtered' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repoId, connection],
  );
  standIn = repoStandIn('acme', 'filtered', { 'README.md': '# filtered\n' });
}, 120_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  standIn?.remove();
  await db?.drop();
});

describe('platform runs', () => {
  it('filtered text after a workspace edit publishes nothing', async () => {
    current = provider([
      {
        id: 'chatcmpl-1',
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
                    arguments: JSON.stringify({ path: 'src/a.txt', content: 'edited' }),
                  },
                },
              ],
            },
          },
        ],
        usage,
      },
      {
        id: 'chatcmpl-2',
        choices: [
          {
            finish_reason: 'content_filter',
            message: { content: 'I updated a.txt; the change is ready for review.' },
          },
        ],
        usage,
      },
    ]);
    const coder = await agent('filter-coder', ['workspace_write', 'workspace_read']);
    const taskId = await readyTask('Filtered after a write', repoId);
    const r = await run(coder, taskId);
    const ev = await assertFiltered(r, taskId, { steps: 2, toolsBefore: 1, withTools: false });
    // The earlier write stays as recorded evidence; nothing reached the repository.
    expect(
      ev.find((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write'),
    ).toBeDefined();
    expect(standIn!.pulls).toEqual([]);
    expect(standIn!.commits).toEqual([]);
    expect(r.output).toBeNull();
    expect(
      await q(`SELECT 1 FROM task_transitions WHERE task_id = $1 AND to_state = 'in_review'`, [
        taskId,
      ]),
    ).toHaveLength(0);
  });

  it('a filtered answer with a syntactically valid tool call never executes it', async () => {
    current = provider([
      {
        choices: [
          {
            finish_reason: 'content_filter',
            message: {
              content: 'Let me look at the task.',
              tool_calls: [{ id: 't1', function: { name: 'task_details', arguments: '{}' } }],
            },
          },
        ],
        usage,
      },
    ]);
    const a = await agent('filter-tool', ['task_details']);
    const taskId = await readyTask('Filtered tool call');
    const r = await run(a, taskId);
    await assertFiltered(r, taskId, { steps: 1, toolsBefore: 0, withTools: true });
    expect(await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1', [r.id])).toEqual(
      [],
    );
  });

  it('a filtered empty answer is reported as filtered, not as empty', async () => {
    current = new Finishing(() => ({ content: '', finishReason: 'content_filter' }));
    const a = await agent('filter-empty', ['task_details']);
    const taskId = await readyTask('Filtered empty');
    const r = await run(a, taskId);
    await assertFiltered(r, taskId, { steps: 1, toolsBefore: 0, withTools: false });
  });

  it('stop, tool_calls and an omitted reason still complete', async () => {
    current = provider([
      {
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{ id: 't1', function: { name: 'task_details', arguments: '{}' } }],
            },
          },
        ],
        usage,
      },
      { choices: [{ finish_reason: 'stop', message: { content: 'Read it; done.' } }], usage },
    ]);
    const a = await agent('filter-positive', ['task_details']);
    const t1 = await readyTask('Normal stop');
    const r1 = await run(a, t1);
    expect(r1.state, r1.failureReason ?? '').toBe('succeeded');
    expect(count(await eventsOf(r1.id), 'TOOL_SUCCEEDED')).toBe(1);
    expect(await taskState(t1)).toBe('in_review');

    // A compatible provider that sends no finish reason at all.
    current = provider([
      {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 't1', function: { name: 'task_details', arguments: '{}' } }],
            },
          },
        ],
        usage,
      },
      { choices: [{ message: { content: 'Done without a reason.' } }], usage },
    ]);
    const t2 = await readyTask('No reason');
    const r2 = await run(a, t2);
    expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
    expect(r2.output).toBe('Done without a reason.');
  });
});

describe('private pool runs', () => {
  let poolId = '';
  beforeAll(async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Filter pool' }, h)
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

  it('a filtered tool call after a pool workspace write runs nothing and publishes nothing', async () => {
    current = new Finishing((n) =>
      n === 0
        ? {
            toolCalls: [call('workspace_write', { path: 'pool.txt', content: 'edited' })],
            finishReason: 'tool_calls',
          }
        : {
            content: 'One more write.',
            toolCalls: [call('workspace_write', { path: 'pool2.txt', content: 'more' })],
            finishReason: 'content_filter',
          },
    );
    const coder = await agent('pool-filter-coder', ['workspace_write', 'workspace_read'], poolId);
    const taskId = await readyTask('Pool filtered', repoId);
    const r = await run(coder, taskId);
    const ev = await assertFiltered(r, taskId, { steps: 2, toolsBefore: 1, withTools: true });
    expect(ev.filter((e) => e.type === 'MODEL_COMPLETED').map((e) => e.payload)).toEqual([
      expect.objectContaining({ workerPool: true, finishReason: 'tool_calls' }),
      expect.objectContaining({ workerPool: true, finishReason: 'content_filter' }),
    ]);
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

  it('a normal stop on the pool still completes', async () => {
    current = new Finishing(() => ({ content: 'Done.', finishReason: 'stop' }));
    const a = await agent('pool-filter-positive', ['task_details'], poolId);
    const taskId = await readyTask('Pool stop');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(await taskState(taskId)).toBe('in_review');
  });
});

describe('planning runs', () => {
  const PLAN = JSON.stringify({
    tasks: [{ key: 'schema', title: 'Design the order schema', acceptanceCriteria: ['Reviewed'] }],
  });
  let objectiveId = '';
  let planner = '';
  beforeAll(async () => {
    planner = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'filter-planner',
            name: 'Planner',
            roleTitle: 'Planner',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:primary'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    objectiveId = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
          .expect(201)
      ).body,
    ).id;
    const commerce = Project.parse(
      (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
    );
    await alice
      .patch(
        `/v1/projects/${p.commerceProject}`,
        { objectiveId },
        { ...h, 'If-Match': `"${commerce.version}"` },
      )
      .expect(200);
  });
  type Draft = {
    id: string;
    status: string;
    failureReason: string | null;
    usage: { promptTokens: number; completionTokens: number } | null;
    usageMeasured: boolean;
    tasks: unknown[];
  };
  async function generate(answer: Partial<ModelResponse>): Promise<Draft> {
    current = new Finishing(() => answer);
    // Read as raw bodies: the draft shape is extended by other work; these fields are stable.
    const d = (
      await alice
        .post(
          `/v1/objectives/${objectiveId}/plan-drafts`,
          { projectId: p.commerceProject, agentId: planner },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body as Draft;
    const end = Date.now() + 30_000;
    for (;;) {
      const cur = (await alice.get(`/v1/plan-drafts/${d.id}`, h).expect(200)).body as Draft;
      if (cur.status !== 'generating') return cur;
      if (Date.now() > end) throw new Error('the plan did not settle');
      await new Promise((res) => setTimeout(res, 150));
    }
  }
  const rows = async (draftId: string) =>
    (
      await q<{ n: number }>(
        'SELECT count(*)::int AS n FROM plan_draft_tasks WHERE draft_id = $1',
        [draftId],
      )
    )[0]!.n;
  const announced = async (draftId: string) =>
    (
      await q<{ event_type: string }>(
        `SELECT event_type FROM outbox_events WHERE aggregate_id = $1
          AND event_type IN ('PlanDraftReady', 'PlanDraftFailed') ORDER BY created_at`,
        [draftId],
      )
    ).map((r) => r.event_type);

  it('filtered but valid plan JSON proposes nothing and fails once', async () => {
    const d = await generate({ content: PLAN, finishReason: 'content_filter' });
    expect(d).toMatchObject({
      status: 'failed',
      usageMeasured: true,
      usage: { promptTokens: 100, completionTokens: 20 },
    });
    expect(d.failureReason).toMatch(
      /^The model provider stopped the planner’s answer with its content filter \(finish reason "content_filter"\)/,
    );
    expect(d.tasks).toEqual([]);
    expect(await rows(d.id)).toBe(0);
    expect(await announced(d.id)).toEqual(['PlanDraftFailed']);
  });

  it('the same JSON with stop, or with no reason, is reviewable', async () => {
    for (const answer of [{ content: PLAN, finishReason: 'stop' }, { content: PLAN }]) {
      const d = await generate(answer);
      expect(d.status, d.failureReason ?? '').toBe('ready');
      expect(await rows(d.id)).toBe(1);
    }
  });
});

describe('workflow replay (ADR-0113)', () => {
  it('a history recorded before the content-filter check replays unchanged', async () => {
    // Recorded with the round-13 workflow: a content_filter answer whose tool call still ran.
    const file = fileURLToPath(
      new URL('../fixtures/histories/agent-run-pre-content-filter.json', import.meta.url),
    );
    const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    await Worker.runReplayHistory({ workflowsPath }, history, 'agent-run-pre-content-filter');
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
        history: await temporal.workflow.getHandle(`agent-run-${id}`).fetchHistory(),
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
