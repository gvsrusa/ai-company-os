import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { interruptAdmission } from '../support/temporal-rpc.js';
import { runNativeJob } from '../support/native-api.js';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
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
 * ADR-0189: a model answer is checked as a whole against the run's remaining tool-call allowance
 * after it is validated (the ADR-0184 ID check decides first) and its usage recorded, before its
 * first call. An answer asking for more calls than are left runs none of them: no tool effect,
 * approval request or delegated pool job, on the platform worker and on a private pool alike.
 * An exact fit runs. During a repair (ADR-0122) the workspace from before the refused answer is
 * finalized through the usual test and publication gates. The per-call deadline check still
 * stops a batch that fits. Histories recorded before the check replay unchanged. Real
 * PostgreSQL, Keycloak tokens, Temporal, the real HTTPS pool job loop and (for the repair) the
 * real Docker sandbox on a real git fixture behind a GitHub stand-in.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const taskQueue = `test-batch-fit-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
const ids: Record<string, string> = {};

type Step = Partial<ModelResponse>;
/** The model's answer for the step (the number of earlier assistant turns). */
let script: (step: number) => Step = () => ({ content: 'unused' });
const modelCalls = { n: 0 };
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    return script(messages.filter((m) => m.role === 'assistant').length);
  });

const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            const f = svc[prop as string];
            if (!f) throw new Error(`no stand-in for ${String(prop)}`);
            return f(owner, name, ...rest);
          },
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
const poolJobs = async (runId: string) =>
  (
    await q<{ kind: string }>('SELECT kind FROM pool_jobs WHERE run_id = $1 ORDER BY created_at', [
      runId,
    ])
  ).map((j) => j.kind);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, f: () => Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};

const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  '',
].join('\n');
const BROKEN_ADD = 'export const add = (a, b) => a - b;\n';
const BROKEN = { 'src/add.mjs': BROKEN_ADD, 'test/add.test.mjs': ADD_TEST };
const FIXED = 'export const add = (a, b) => a + b;\n';

async function repository(name: string) {
  const id = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: `https://github.com/acme/${name}` },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, BROKEN);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}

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
async function agent(slug: string, workerPoolId: string | null = null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: ['task_details', 'workspace_write', 'workspace_read', 'run_tests'],
          modelRoutes: ['test:primary'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function run(agentId: string, taskId: string, testRepair = false) {
  modelCalls.n = 0;
  const r = AgentRun.parse(
    (
      await alice
        .post(`/v1/tasks/${taskId}/runs`, { agentId, ...(testRepair ? { testRepair } : {}) }, h)
        .expect(202)
    ).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      r.id,
      (x) => x.state !== 'queued' && x.state !== 'running',
      180_000,
    ),
  );
}

/** Two reads first (two of the three calls), then the write and test batch: 2 asked, 1 left. */
const oversized = (step: number): Step =>
  step === 0
    ? { toolCalls: [call('task_details'), call('task_details')] }
    : step === 1
      ? {
          toolCalls: [
            call('workspace_write', { path: 'src/add.mjs', content: FIXED }),
            call('run_tests'),
          ],
        }
      : { content: 'unreachable' };
const OVER_REASON =
  "tool_batch_over_allowance: Requested 2 tool calls with 1 remaining. None of them ran; the run's tool-call limit is 3";

/** Everything the refused answer must not have caused, and the one outcome it has. */
async function assertRefusedBatch(r: AgentRun, taskId: string, pooled: boolean) {
  expect(r.state).toBe('failed');
  expect(r.outcome).toBe('budget_exhausted');
  expect(r.failureReason).toBe(OVER_REASON);
  const ev = await eventsOf(r.id);
  const terminal = ev.filter((e) => TERMINAL.includes(e.type));
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.type).toBe('BUDGET_EXHAUSTED');
  expect(terminal[0]?.payload).toMatchObject({
    reason: OVER_REASON,
    oversizedToolBatch: { requested: 2, remaining: 1, limit: 3 },
  });
  // The deciding answer's usage was recorded exactly once, with the step.
  expect(r.usage).toMatchObject({ steps: 2, toolCalls: 2 });
  expect(count(ev, 'MODEL_COMPLETED')).toBe(2);
  expect(modelCalls.n).toBe(2);
  // Only the first answer's two reads ran: nothing after the second model step.
  const second = ev.filter((e) => e.type === 'MODEL_COMPLETED')[1]?.seq ?? 0;
  const tools = ev.filter((e) => e.type === 'TOOL_REQUESTED');
  expect(tools).toHaveLength(2);
  expect(tools.every((e) => e.seq < second)).toBe(true);
  expect(ev.filter((e) => e.seq > second && e.type.startsWith('TOOL_'))).toEqual([]);
  const effects = await q<{ kind: string; seq: number }>(
    `SELECT kind, seq FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'tool'`,
    [r.id],
  );
  expect(effects).toHaveLength(2);
  expect(effects.every((e) => e.seq < second)).toBe(true);
  expect(await q('SELECT 1 FROM approval_requests WHERE run_id = $1', [r.id])).toEqual([]);
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toEqual([]);
  expect(count(ev, 'PR_OPENED')).toBe(0);
  expect(count(ev, 'SANDBOX_EXECUTED')).toBe(0);
  if (pooled)
    expect(await poolJobs(r.id)).toEqual(['prepare_workspace', 'model_step', 'model_step']);
  expect(await taskState(taskId)).toBe('failed');
  return ev;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'batch-fit');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_write', 'workspace_read', 'run_tests'],
        allowedModelRoutes: ['test:primary'],
        maxSteps: 6,
        maxToolCalls: 3,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 300,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}FIT_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  connection = (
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
  ids.hosted = await agent('fit-hosted');
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Fit pool' }, h)
        .expect(201)
    ).body,
  );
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
      modelFor: () => modelFor(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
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
  ids.pooled = await agent('fit-pooled', pool.id);
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  for (const s of standIns.values()) s.remove();
  await db?.drop();
});

describe('the whole batch must fit the remaining allowance (ADR-0189)', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    const agentOf = () => ids[mode] ?? '';

    it(`${mode}: a write and test batch with one call left runs neither; usage once`, async () => {
      const { id, s } = await repository(`fit-over-${mode}`);
      script = oversized;
      const taskId = await readyTask(`Oversized ${mode}`, id);
      const r = await run(agentOf(), taskId);
      await assertRefusedBatch(r, taskId, mode === 'pooled');
      // The write never reached the workspace or the repository.
      expect(s.commits).toEqual([]);
      expect(s.pulls).toEqual([]);
    }, 240_000);

    it(`${mode}: an exact fit runs every call of the batch`, async () => {
      const { id, s } = await repository(`fit-exact-${mode}`);
      script = (step) =>
        step === 0
          ? { toolCalls: [call('task_details')] }
          : step === 1
            ? {
                toolCalls: [
                  call('workspace_write', {
                    path: 'src/add.mjs',
                    content: FIXED,
                    revision: fileRevision(BROKEN_ADD),
                  }),
                  call('workspace_read', { path: 'src/add.mjs' }),
                ],
              }
            : { content: 'Fixed add.' };
      const taskId = await readyTask(`Exact ${mode}`, id);
      const r = await run(agentOf(), taskId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(r.usage).toMatchObject({ steps: 3, toolCalls: 3 });
      const ev = await eventsOf(r.id);
      expect(count(ev, 'TOOL_REQUESTED')).toBe(3);
      expect(ev.find((e) => TERMINAL.includes(e.type))?.payload).not.toHaveProperty(
        'oversizedToolBatch',
      );
      expect(s.pulls).toHaveLength(1);
      const head = s.pulls[0]?.headSha ?? '';
      expect(s.show(head, 'src/add.mjs')).toBe(FIXED.trim());
      if (mode === 'pooled')
        expect((await poolJobs(r.id)).filter((k) => k === 'workspace_tool')).toHaveLength(2);
    }, 240_000);

    it(`${mode}: a duplicate-ID batch that is also oversized is decided by the ID check`, async () => {
      const { id, s } = await repository(`fit-dup-${mode}`);
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                {
                  id: 'dup-id',
                  name: 'workspace_write',
                  arguments: { path: 'a.txt', content: 'x' },
                },
                {
                  id: 'dup-id',
                  name: 'workspace_write',
                  arguments: { path: 'b.txt', content: 'y' },
                },
                call('run_tests'),
                call('task_details'),
              ],
            }
          : { content: 'unreachable' };
      const taskId = await readyTask(`Duplicate and oversized ${mode}`, id);
      const r = await run(agentOf(), taskId);
      expect(r.state).toBe('failed');
      expect(r.outcome).toBe('failed');
      expect(r.failureReason).toMatch(
        /^ambiguous_tool_batch: .* its 4 tool calls .*\(calls 1 and 2\)/,
      );
      const ev = await eventsOf(r.id);
      const terminal = ev.filter((e) => TERMINAL.includes(e.type));
      expect(terminal.map((e) => e.type)).toEqual(['RUN_FAILED']);
      expect(terminal[0]?.payload).toMatchObject({
        ambiguousToolCalls: { calls: 4, positions: [[1, 2]] },
      });
      expect(terminal[0]?.payload).not.toHaveProperty('oversizedToolBatch');
      expect(r.usage).toMatchObject({ steps: 1, toolCalls: 0 });
      expect(count(ev, 'MODEL_COMPLETED')).toBe(1);
      expect(modelCalls.n).toBe(1);
      expect(count(ev, 'TOOL_REQUESTED')).toBe(0);
      expect(
        await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = $2', [
          r.id,
          'tool',
        ]),
      ).toEqual([]);
      expect(await q('SELECT 1 FROM approval_requests WHERE run_id = $1', [r.id])).toEqual([]);
      expect(s.commits).toEqual([]);
      if (mode === 'pooled')
        expect(await poolJobs(r.id)).toEqual(['prepare_workspace', 'model_step']);
    }, 240_000);
  }
});

describe.skipIf(!dockerUp)('a refused batch during the repair (ADR-0189, ADR-0122)', () => {
  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}: the workspace from before the refused batch is tested and published once`, async () => {
      const { id, s } = await repository(`fit-repair-${mode}`);
      // Two notes (two of three calls), a final answer whose report fails, the repair offered
      // with one call left, then a fix and a test in one answer: refused as a whole.
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                call('workspace_write', { path: 'NOTES.md', content: 'notes\n' }),
                call('workspace_write', { path: 'MORE.md', content: 'more\n' }),
              ],
            }
          : step === 1
            ? { content: 'Done.' }
            : step === 2
              ? {
                  toolCalls: [
                    call('workspace_write', {
                      path: 'src/add.mjs',
                      content: FIXED,
                      revision: fileRevision(BROKEN_ADD),
                    }),
                    call('run_tests'),
                  ],
                }
              : { content: 'unreachable' };
      const taskId = await readyTask(`Repair refused ${mode}`, id);
      const r = await run(ids[mode] ?? '', taskId, true);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(r.outcome).toBe('completed_unverified');
      expect(modelCalls.n).toBe(3);
      expect(r.usage).toMatchObject({ steps: 3, toolCalls: 2 });
      const ev = await eventsOf(r.id);
      expect(count(ev, 'TEST_REPAIR_REQUESTED')).toBe(1);
      const third = ev.filter((e) => e.type === 'MODEL_COMPLETED')[2]?.seq ?? 0;
      expect(ev.filter((e) => e.seq > third && e.type.startsWith('TOOL_'))).toEqual([]);
      // Both final reports test the same (unrepaired) workspace; one draft pull request.
      const reports = ev
        .filter(
          (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
        )
        .map((e) => e.payload as { revision: string; report: { outcome: string } });
      expect(reports.map((x) => x.report.outcome)).toEqual(['failed', 'failed']);
      expect(reports[1]?.revision).toBe(reports[0]?.revision);
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]?.draft).toBe(true);
      const head = s.pulls[0]?.headSha ?? '';
      expect(s.show(head, 'src/add.mjs')).toBe(BROKEN_ADD.trim());
      expect(s.show(head, 'NOTES.md')).toBe('notes');
      const terminal = ev.filter((e) => TERMINAL.includes(e.type));
      expect(terminal.map((e) => e.type)).toEqual(['RUN_COMPLETED']);
      expect(terminal[0]?.payload).toMatchObject({
        oversizedToolBatch: { requested: 2, remaining: 1, limit: 3 },
      });
      expect(r.output).toContain(
        'The repair attempt stopped before the agent finished it (tool_batch_over_allowance: Requested 2 tool calls with 1 remaining.',
      );
      expect(r.output).toContain('the workspace was published as it stands');
      if (mode === 'pooled')
        expect((await poolJobs(r.id)).filter((k) => k === 'workspace_tool')).toHaveLength(2);
    }, 300_000);
});

describe('the per-call deadline still applies to a batch that fits (ADR-0092)', () => {
  it('a tool that crosses the deadline finishes; the second never starts', async () => {
    script = (step) =>
      step === 0
        ? { toolCalls: [call('task_details'), call('task_details')] }
        : { content: 'never' };
    modelCalls.n = 0;
    const taskId = await readyTask('Deadline mid-batch');
    const workflow = await interruptAdmission(
      db,
      alice,
      '/v1/tasks/' + taskId + '/runs',
      { agentId: ids.hosted },
      h,
      { ...api.nativeEnv, TEMPORAL_TASK_QUEUE: taskQueue },
    );
    const created = { id: workflow.slice('agent-run-'.length) };
    await q(
      `UPDATE agent_runs SET limits = jsonb_set(limits, '{maxDurationSeconds}', '3') WHERE id = $1`,
      [created.id],
    );
    // The first tool (seq 10..12) is held at its result record until after the deadline.
    const hold = new pg.Client({ connectionString: db.superUrl });
    await hold.connect();
    try {
      await hold.query('BEGIN');
      await hold.query(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
         SELECT tenant_id, company_id, id, 12, 'TOOL_SUCCEEDED', '{}'::jsonb FROM agent_runs WHERE id = $1`,
        [created.id],
      );
      await q('UPDATE run_dispatches SET due_at=now() WHERE run_id=$1', [created.id]);
      expect(
        await runNativeJob(db.runtimeUrl, 'reconcile-dispatches', {
          ...api.nativeEnv,
          TEMPORAL_TASK_QUEUE: taskQueue,
        }),
      ).toMatchObject({ started: 1 });
      await until(
        'the first tool',
        async () =>
          (
            await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = $2', [
              created.id,
              'tool',
            ])
          ).length === 1,
      );
      const [row] = await q<{ deadline: Date }>(
        'SELECT deadline_at AS deadline FROM agent_runs WHERE id = $1',
        [created.id],
      );
      await sleep(Math.max(0, (row?.deadline.getTime() ?? Date.now()) - Date.now()) + 500);
      await hold.query('ROLLBACK');
    } finally {
      await hold.end();
    }
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        tenant,
        created.id,
        (x) => x.state !== 'queued' && x.state !== 'running',
      ),
    );
    expect(done).toMatchObject({ state: 'failed', outcome: 'budget_exhausted' });
    expect(done.failureReason).toBe('duration limit of 3s reached');
    const ev = await eventsOf(created.id);
    expect(ev.filter((e) => e.type === 'TOOL_REQUESTED').map((e) => e.seq)).toEqual([10]);
    expect(ev.find((e) => e.seq === 12)?.type).toBe('TOOL_SUCCEEDED');
    expect(ev.find((e) => TERMINAL.includes(e.type))?.payload).not.toHaveProperty(
      'oversizedToolBatch',
    );
    expect(modelCalls.n).toBe(1);
  }, 120_000);
});

describe('workflow replay (ADR-0189)', () => {
  it('a history recorded before the check (an oversized batch ran its first call) replays unchanged', async () => {
    const file = fileURLToPath(
      new URL('../fixtures/histories/agent-run-pre-tool-batch-fit.json', import.meta.url),
    );
    const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    await Worker.runReplayHistory({ workflowsPath }, history, 'agent-run-pre-tool-batch-fit');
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
