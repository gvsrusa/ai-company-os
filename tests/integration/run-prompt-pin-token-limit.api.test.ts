import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import { createDb } from '@aicos/database';
import { spendLedgerTaskQueue } from '@aicos/domain';
import type { ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createActivities, type Deps } from '../../apps/worker/src/activities.js';
import { createPlanningActivities } from '../../apps/worker/src/planning.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import {
  createTenant,
  startApi,
  TEST_ENVELOPE_KEY,
  type ApiClient,
  type TestApi,
} from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { call, ScriptedModel, waitForRun } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0102, two run-loop guarantees, on real PostgreSQL, Keycloak tokens, Temporal, the
 * run-bound worker role and (for pool runs) the real HTTPS pool job loop:
 *
 * 1. A run is performed under the employee name, role title and instructions it was queued
 *    with (pinned with the run), whatever edit lands before the worker takes it, on the platform,
 *    on a private pool and across a retried start activity. A legacy queued run without a
 *    snapshot runs on the live row only while its version and digest match; otherwise it fails
 *    before any model call, tool effect or charge.
 * 2. A model answer that takes the run over `maxTotalTokens` ends it `budget_exhausted` before
 *    any of its tool calls or a publication; exactly at the limit it may still finish.
 *    A workflow history recorded before the change replays unchanged.
 */
let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const taskQueue = `test-pin-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
let standIn: RepoStandIn | null = null;
let repoId = '';
let poolId = '';
let temporal: Client;
const LIMIT = 1000;

type Step = Partial<ModelResponse>;
/** Every model request the platform or the pool sent, with its system prompt. */
const sent: { system: string }[] = [];
let script: (n: number) => Step = () => ({ content: 'Done.' });
class Recording extends ScriptedModel {
  constructor() {
    super((n) => script(n));
  }
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    sent.push({ system: req.messages[0]?.content ?? '' });
    return super.chat(req);
  }
}
const model = new Recording();

/** Test hooks around the real startRun activity (same activities as the production worker). */
const hooks: { before?: () => Promise<void>; afterFirst?: () => Promise<void> } = {};
let startCalls = 0;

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
const digest = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const finished = (id: string) =>
  waitForRun(alice, tenant, id, (r) => r.state !== 'queued' && r.state !== 'running', 90_000).then(
    (r) => AgentRun.parse(r),
  );

async function readyTask(title: string, coding = false) {
  const t = (
    await alice
      .post(
        `/v1/projects/${coding ? p.commerceProject : p.analyticsProject}/tasks`,
        {
          title,
          description: 'Do it.',
          acceptanceCriteria: ['Done'],
          ...(coding ? { repositoryId: repoId } : {}),
        },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id as string;
}
async function agent(
  slug: string,
  tools: string[],
  opts: { pool?: boolean; instructions?: string; name?: string; roleTitle?: string } = {},
) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: opts.name ?? slug,
          roleTitle: opts.roleTitle ?? 'Engineer',
          instructions: opts.instructions ?? 'Do the task.',
          allowedTools: tools,
          modelRoutes: ['test:primary'],
          workerPoolId: opts.pool ? poolId : null,
        },
        h,
      )
      .expect(201)
  ).body as { id: string; version: number };
}
const queue = async (agentId: string, taskId: string) =>
  AgentRun.parse((await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body);
async function run(agentId: string, taskId: string) {
  sent.length = 0;
  model.calls = 0;
  return finished((await queue(agentId, taskId)).id);
}
const editAgent = async (id: string, body: Record<string, unknown>) => {
  const cur = (await alice.get(`/v1/agents/${id}`, h).expect(200)).body as { version: number };
  return (await alice.patch(`/v1/agents/${id}`, body, ifm(cur.version)).expect(200)).body as {
    version: number;
    instructionsDigest: string;
  };
};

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

/** The real worker activities on both queues, with test hooks around startRun only. */
async function startWorker() {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
  const deps: Deps = {
    db: wdb,
    envelopeKey: TEST_ENVELOPE_KEY,
    modelFor: () => model,
    log: pino({ level: 'silent' }),
    loopbackIntegrations: true,
    secretKeyring: null,
    repoFor,
  };
  const real = createActivities(deps);
  const activities = {
    ...real,
    ...createPlanningActivities(deps),
    async startRun(token: string) {
      startCalls += 1;
      const before = hooks.before;
      hooks.before = undefined;
      if (before) await before();
      const ctx = await real.startRun(token);
      const after = hooks.afterFirst;
      if (after) {
        hooks.afterFirst = undefined;
        await after();
        // A retryable failure after the start committed: Temporal runs the activity again.
        throw new Error('the start result was lost (test)');
      }
      return ctx;
    },
  };
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  const workers = await Promise.all(
    [taskQueue, spendLedgerTaskQueue(taskQueue)].map((tq) =>
      Worker.create({
        connection,
        namespace: 'aicos',
        taskQueue: tq,
        workflowsPath,
        activities,
        shutdownGraceTime: '2 seconds',
      }),
    ),
  );
  const running = workers.map((w) => w.run());
  stops.push(async () => {
    for (const w of workers) w.shutdown();
    await Promise.allSettled(running);
    await connection.close();
    await wdb.destroy();
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'prompt-pin');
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
        maxTotalTokens: LIMIT,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}PIN_GH_TOKEN`;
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
        { url: 'https://github.com/acme/pinned' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repoId, connection],
  );
  standIn = repoStandIn('acme', 'pinned', { 'README.md': '# pinned\n' });

  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pin pool' }, h)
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
      modelFor: () => model,
      log: pino({ level: 'silent' }),
      repoFor,
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const polling = client.run();
  stops.push(async () => {
    client.stop();
    await polling;
  });
  await startWorker();
  const tc = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  temporal = new Client({ connection: tc, namespace: 'aicos' });
  stops.push(() => tc.close());
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await api?.close();
  standIn?.remove();
  await db?.drop();
});

// ------------------------------------------------------------------ 1. pinned prompt
describe('the run uses the instructions it was queued with (ADR-0102)', () => {
  const A = { name: 'Ada', roleTitle: 'Analyst', instructions: 'PIN-A: answer in one line.' };
  const B = { name: 'Bea', roleTitle: 'Reviewer', instructions: 'PIN-B: answer in two lines.' };
  const expectPrompt = (system: string, v: typeof A, not: typeof A) => {
    expect(system).toContain(`You are ${v.name}, working as ${v.roleTitle}`);
    expect(system).toContain(v.instructions);
    expect(system).not.toContain(not.instructions);
    expect(system).not.toContain(not.name);
  };
  /** Instruction text is never copied to events, audit metadata or the outbox. */
  const assertNotLogged = async (text: string) => {
    for (const table of ['audit_events', 'outbox_events']) {
      const col = table === 'audit_events' ? 'event_metadata' : 'payload';
      expect(
        await q(`SELECT 1 FROM ${table} WHERE tenant_id = $1 AND ${col}::text LIKE $2`, [
          tenant,
          `%${text}%`,
        ]),
        table,
      ).toEqual([]);
    }
    expect(await q(`SELECT 1 FROM run_events WHERE payload::text LIKE $1`, [`%${text}%`])).toEqual(
      [],
    );
  };

  for (const path of ['platform', 'pool'] as const) {
    it(`an edit between queueing and pickup does not change the run (${path})`, async () => {
      script = () => ({ content: 'Answered.' });
      const a = await agent(`pin-${path}`, ['task_details'], { ...A, pool: path === 'pool' });
      const taskA = await readyTask(`Pinned ${path} A`);
      let edited: { version: number; instructionsDigest: string } | null = null;
      hooks.before = async () => {
        edited = await editAgent(a.id, B);
      };
      const r1 = await run(a.id, taskA);
      expect(r1.state, r1.failureReason ?? '').toBe('succeeded');
      expect(edited).not.toBeNull();
      // The actual model request and the recorded identity both name version A.
      expect(sent).toHaveLength(1);
      expectPrompt(sent[0]!.system, A, B);
      expect(r1).toMatchObject({
        agentVersion: a.version,
        instructionsDigest: digest(A.instructions),
        instructionsPinned: true,
      });
      const started = (await eventsOf(r1.id)).find((e) => e.type === 'RUN_STARTED')!;
      expect(started.payload.agentVersion).toBe(a.version);

      // A later run picks up the edit.
      const taskB = await readyTask(`Pinned ${path} B`);
      const r2 = await run(a.id, taskB);
      expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
      expectPrompt(sent[0]!.system, B, A);
      expect(r2).toMatchObject({
        agentVersion: edited!.version,
        instructionsDigest: digest(B.instructions),
      });
      await assertNotLogged('PIN-A:');
      await assertNotLogged('PIN-B:');
    });
  }

  it('a retried start activity still uses the pinned instructions', async () => {
    script = () => ({ content: 'Answered.' });
    const a = await agent('pin-retry', ['task_details'], A);
    const taskId = await readyTask('Pinned across a retry');
    const before = startCalls;
    hooks.afterFirst = async () => {
      await editAgent(a.id, B);
    };
    const r = await run(a.id, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(startCalls - before).toBe(2);
    expect(sent).toHaveLength(1);
    expectPrompt(sent[0]!.system, A, B);
    expect(r.instructionsDigest).toBe(digest(A.instructions));
    expect(count(await eventsOf(r.id), 'RUN_STARTED')).toBe(1);
  });

  it('a legacy queued run uses the live row only while it is unchanged', async () => {
    script = () => ({ content: 'Answered.' });
    const a = await agent('pin-legacy', ['task_details'], A);
    // Unchanged employee: the legacy run (no snapshot, as before migration 0089) runs on it.
    const t1 = await readyTask('Legacy unchanged');
    hooks.before = async () => {
      await q(
        `UPDATE agent_runs SET agent_name_snapshot = NULL, role_title_snapshot = NULL, instructions_snapshot = NULL WHERE task_id = $1`,
        [t1],
      );
    };
    const r1 = await run(a.id, t1);
    expect(r1.state, r1.failureReason ?? '').toBe('succeeded');
    expect(r1.instructionsPinned).toBe(false);
    expectPrompt(sent[0]!.system, A, B);

    // Changed employee: refused before any model call, tool effect or charge.
    script = () => ({ toolCalls: [call('task_details')] });
    const t2 = await readyTask('Legacy changed');
    hooks.before = async () => {
      await q(
        `UPDATE agent_runs SET agent_name_snapshot = NULL, role_title_snapshot = NULL, instructions_snapshot = NULL WHERE task_id = $1`,
        [t2],
      );
      await editAgent(a.id, B);
    };
    const r2 = await run(a.id, t2);
    expect(r2).toMatchObject({ state: 'failed', outcome: 'failed' });
    expect(r2.failureReason).toMatch(
      /^InstructionsChanged: instructions_changed: the AI employee was edited \(now version \d+\) after this run was queued with version \d+/,
    );
    expect(r2.failureReason).toMatch(/Start a new run/);
    expect(r2.failureReason).not.toContain('PIN-');
    expect(model.calls).toBe(0);
    const ev = await eventsOf(r2.id);
    expect(ev.map((e) => e.type)).toEqual(['RUN_QUEUED', 'RUN_FAILED']);
    expect(await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1', [r2.id])).toEqual(
      [],
    );
    expect(await q('SELECT 1 FROM model_spend_reservations WHERE run_id = $1', [r2.id])).toEqual(
      [],
    );
    expect(r2.usage).toMatchObject({ steps: 0, toolCalls: 0, costMicros: 0 });
  });

  it('the database refuses a snapshot that is not the employee at the recorded version', async () => {
    const [row] = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND instructions_snapshot IS NOT NULL AND state = 'succeeded' LIMIT 1`,
      [tenant],
    );
    const copy = (set: string) =>
      db.su.query(
        `INSERT INTO agent_runs (id, tenant_id, company_id, project_id, task_id, agent_id, agent_version,
           instructions_digest, model_provider, model_id, adapter_id, workflow_id, state, outcome,
           usage, started_at, ended_at, limits, effective_tools, model_routes, routing, initiated_by,
           agent_name_snapshot, role_title_snapshot, instructions_snapshot)
         SELECT gen_random_uuid(), tenant_id, company_id, project_id, task_id, agent_id, agent_version,
           instructions_digest, model_provider, model_id, adapter_id, 'agent-run-copy-' || gen_random_uuid(),
           state, outcome, usage, started_at, ended_at, limits, effective_tools, model_routes, routing, initiated_by, ${set}
           FROM agent_runs WHERE id = $1`,
        [row!.id],
      );
    // Not the employee's name or instructions at the recorded version.
    await expect(copy(`'Mallory', role_title_snapshot, instructions_snapshot`)).rejects.toThrow(
      /does not match the employee/,
    );
    await expect(
      copy(`agent_name_snapshot, role_title_snapshot, 'other instructions'`),
    ).rejects.toThrow(/does not match the employee/);
    // A partial snapshot is refused.
    await expect(copy(`agent_name_snapshot, NULL, instructions_snapshot`)).rejects.toThrow(
      /agent_runs_prompt_snapshot_check/,
    );
    // The digest check holds on its own, even with triggers disabled (superuser only).
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await expect(
        copy(`agent_name_snapshot, role_title_snapshot, 'other instructions'`),
      ).rejects.toThrow(/agent_runs_prompt_snapshot_check/);
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
  });

  it('neither database role can change a pinned snapshot', async () => {
    for (const role of ['app_runtime', 'aicos_worker']) {
      const r = await q<{ ok: boolean }>(
        `SELECT has_column_privilege($1, 'agent_runs', 'instructions_snapshot', 'UPDATE')
             OR has_column_privilege($1, 'agent_runs', 'agent_name_snapshot', 'UPDATE')
             OR has_column_privilege($1, 'agent_runs', 'role_title_snapshot', 'UPDATE') AS ok`,
        [role],
      );
      expect(r[0]!.ok, role).toBe(false);
    }
  });
});

// ------------------------------------------------------------------ 2. post-response token limit
/** One terminal outcome; the answer's usage recorded; nothing of it executed or published. */
async function assertOverLimit(
  r: AgentRun,
  taskId: string,
  e: { steps: number; tokens: number; toolsBefore: number },
) {
  expect(r).toMatchObject({ state: 'failed', outcome: 'budget_exhausted', output: null });
  expect(r.failureReason).toBe(
    `token_limit_exceeded: the model's answer brought the run to ${e.tokens} tokens, over its limit of ${LIMIT}; none of its tool calls ran and nothing was published`,
  );
  expect(r.usage.steps).toBe(e.steps);
  expect(r.usage.promptTokens + r.usage.completionTokens).toBe(e.tokens);
  expect(r.usage.toolCalls).toBe(e.toolsBefore);
  const ev = await eventsOf(r.id);
  const terminal = ev.filter((x) => TERMINAL.includes(x.type));
  expect(terminal).toHaveLength(1);
  expect(terminal[0]!).toMatchObject({
    type: 'BUDGET_EXHAUSTED',
    payload: { tokenLimit: LIMIT, tokensUsed: e.tokens },
  });
  expect(count(ev, 'MODEL_COMPLETED')).toBe(e.steps);
  expect(count(ev, 'TOOL_REQUESTED')).toBe(e.toolsBefore);
  expect(model.calls).toBe(e.steps);
  expect(
    await q(`SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'publication'`, [
      r.id,
    ]),
  ).toEqual([]);
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toEqual([]);
  const [t] = await q<{ state: string }>('SELECT state FROM tasks WHERE id = $1', [taskId]);
  expect(t!.state).toBe('failed');
  return ev;
}

for (const path of ['platform', 'pool'] as const) {
  describe(`a model answer over the token limit starts nothing (${path}, ADR-0102)`, () => {
    const pool = path === 'pool';
    it('an over-limit tool batch runs none of its tools', async () => {
      script = () => ({
        toolCalls: [call('task_details'), call('task_details')],
        promptTokens: 900,
        completionTokens: 150,
      });
      const a = await agent(`over-tools-${path}`, ['task_details'], { pool });
      const taskId = await readyTask(`Over-limit tools ${path}`);
      const r = await run(a.id, taskId);
      await assertOverLimit(r, taskId, { steps: 1, tokens: 1050, toolsBefore: 0 });
      expect(await q('SELECT 1 FROM run_effect_authorizations WHERE run_id = $1', [r.id])).toEqual(
        [],
      );
    });

    it('a final answer over the limit does not publish the pending workspace changes', async () => {
      const pullsBefore = standIn!.pulls.length;
      const commitsBefore = standIn!.commits.length;
      script = (n) =>
        n === 0
          ? { toolCalls: [call('workspace_write', { path: `over-${path}.txt`, content: 'x' })] }
          : { content: 'Wrote the file.', promptTokens: 800, completionTokens: 100 };
      const a = await agent(`over-coder-${path}`, ['workspace_write', 'workspace_read'], {
        pool,
      });
      const taskId = await readyTask(`Over-limit publish ${path}`, true);
      const r = await run(a.id, taskId);
      const ev = await assertOverLimit(r, taskId, { steps: 2, tokens: 1020, toolsBefore: 1 });
      // The earlier write stays as recorded evidence; nothing reached the repository.
      expect(
        ev.find((x) => x.type === 'TOOL_SUCCEEDED' && x.payload.tool === 'workspace_write'),
      ).toBeDefined();
      expect(standIn!.pulls.length).toBe(pullsBefore);
      expect(standIn!.commits.length).toBe(commitsBefore);
      if (pool) {
        const jobs = await q<{ kind: string }>(
          'SELECT kind FROM pool_jobs WHERE run_id = $1 ORDER BY created_at',
          [r.id],
        );
        expect(jobs.map((j) => j.kind)).not.toContain('publish');
      }
    });

    it('a plain final answer over the limit is not an output', async () => {
      script = () => ({ content: 'The answer.', promptTokens: 950, completionTokens: 51 });
      const a = await agent(`over-final-${path}`, ['task_details'], { pool });
      const taskId = await readyTask(`Over-limit answer ${path}`);
      const r = await run(a.id, taskId);
      await assertOverLimit(r, taskId, { steps: 1, tokens: 1001, toolsBefore: 0 });
    });

    it('a final answer exactly at the limit finishes', async () => {
      script = () => ({ content: 'Exactly enough.', promptTokens: 900, completionTokens: 100 });
      const a = await agent(`exact-final-${path}`, ['task_details'], { pool });
      const taskId = await readyTask(`Exact-limit answer ${path}`);
      const r = await run(a.id, taskId);
      expect(r).toMatchObject({ state: 'succeeded', outcome: 'completed_unverified' });
      expect(r.output).toBe('Exactly enough.');
      expect(r.usage.promptTokens + r.usage.completionTokens).toBe(LIMIT);
    });
  });
}

describe('controls at and under the limit (platform)', () => {
  it('a tool batch exactly at the limit runs, and no further model step is made', async () => {
    script = () => ({
      toolCalls: [call('task_details')],
      promptTokens: 900,
      completionTokens: 100,
    });
    const a = await agent('exact-tools', ['task_details']);
    const taskId = await readyTask('Exact-limit tools');
    const r = await run(a.id, taskId);
    expect(r).toMatchObject({ outcome: 'budget_exhausted' });
    expect(r.failureReason).toBe(`token limit of ${LIMIT} reached`);
    expect(r.usage).toMatchObject({ steps: 1, toolCalls: 1 });
    const ev = await eventsOf(r.id);
    expect(count(ev, 'TOOL_SUCCEEDED')).toBe(1);
    expect(model.calls).toBe(1);
    expect(ev.find((x) => x.type === 'BUDGET_EXHAUSTED')!.payload.tokenLimit).toBeUndefined();
  });

  it('a final answer one token under the limit finishes', async () => {
    script = () => ({ content: 'Just under.', promptTokens: 899, completionTokens: 100 });
    const a = await agent('under-final', ['task_details']);
    const taskId = await readyTask('One under');
    const r = await run(a.id, taskId);
    expect(r).toMatchObject({ state: 'succeeded', outcome: 'completed_unverified' });
    expect(r.usage.promptTokens + r.usage.completionTokens).toBe(LIMIT - 1);
  });
});

describe('workflow replay (ADR-0102)', () => {
  it('a history recorded before the token-limit check replays unchanged', async () => {
    // Recorded with the workflow as of round 11: an over-limit tool batch whose tool still ran.
    const file = fileURLToPath(
      new URL('../fixtures/histories/agent-run-pre-token-limit.json', import.meta.url),
    );
    const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    await Worker.runReplayHistory({ workflowsPath }, history, 'agent-run-pre-token-limit');
  });

  it('the histories recorded here replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThan(10);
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
