import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  Objective,
  PlanDraft,
  Project,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { OllamaAdapter } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { modelRegistry } from '../../apps/worker/src/models.js';
import {
  createPoolActivities,
  PoolJobError,
  type PoolActivities,
  type PoolDeps,
} from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { firstIssue, PoolModelInput } from '../../apps/worker/src/pool-contract.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { startOllamaStub, type OllamaStub, type OllamaStubAnswer } from '../support/ollama-stub.js';

/**
 * ADR-0119: the output allowance the platform computes for each model call (the run's pinned
 * token limit minus its recorded usage, at most 4096) reaches the provider on local Ollama
 * routes (`options.num_predict`) and on private pools (the leased model_step job carries it; the
 * pool may enforce a smaller cap), fallback calls and planning included. The post-response
 * token-limit check (ADR-0102) still decides: an over-limit answer with a valid tool call has its
 * usage recorded and starts nothing. A pool worker released before the field refuses the job
 * before any model call. Real PostgreSQL, Keycloak tokens, Temporal, the run-bound worker role,
 * the real HTTPS pool job loop and the real OllamaAdapter; only the Ollama server is a stand-in
 * (so the request on the wire can be inspected), plus one check against the real local Ollama.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const ollamaUp = await fetch(`${OLLAMA}/api/tags`).then(
  async (r) =>
    r.ok &&
    ((await r.json()) as { models: { name: string }[] }).models.some((m) => m.name === 'qwen3:4b'),
  () => false,
);

let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let platformStub: OllamaStub;
let poolStub: OllamaStub;
let standIn: RepoStandIn | null = null;
let repoId = '';
let temporal: Client;
const pools: Record<'current' | 'capped' | 'legacy', string> = {
  current: '',
  capped: '',
  legacy: '',
};
const stops: (() => Promise<void>)[] = [];
const taskQueue = `test-allowance-${randomUUID()}`;
const LIMIT = 1000;
const POOL_CAP = 200;
const FLAKY = 'ollama:flaky';
const STUB = 'ollama:stub';

/** The stand-in's answer for a model and its n-th call since the last reset (both servers). */
let script: (model: string, n: number) => OllamaStubAnswer = () => ({ content: 'Done.' });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const count = (rows: { type: string }[], type: string) =>
  rows.filter((e) => e.type === type).length;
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
async function agent(slug: string, tools: string[], routes: string[], pool: string | null) {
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
          modelRoutes: routes,
          workerPoolId: pool,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function run(agentId: string, taskId: string) {
  platformStub.reset();
  poolStub.reset();
  const queued = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return finished(queued.id);
}
const modelJobs = (runId: string) =>
  q<{ input: { route: string; maxOutputTokens?: number }; status: string; error_type: string }>(
    `SELECT input, status, error_type FROM pool_jobs WHERE run_id = $1 AND kind = 'model_step' ORDER BY created_at, seq`,
    [runId],
  );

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

/**
 * A pool worker as released before ADR-0119: its model_step input schema has no output
 * allowance and, like every released worker, refuses unknown fields before any model call.
 */
const LegacyPoolModelInput = PoolModelInput.omit({ maxOutputTokens: true }).strict();
function legacyActivities(deps: PoolDeps): PoolActivities {
  const current = createPoolActivities(deps);
  return {
    ...current,
    async poolModelCall(raw, signal) {
      const r = LegacyPoolModelInput.safeParse(raw);
      if (!r.success)
        throw new PoolJobError(
          'PoolInputInvalid',
          `invalid pool job input: ${firstIssue(r.error)}`,
        );
      return current.poolModelCall(raw, signal);
    },
  };
}

async function startPool(name: keyof typeof pools, make: (d: PoolDeps) => PoolActivities) {
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: `Allowance ${name}` }, h)
        .expect(201)
    ).body,
  );
  pools[name] = pool.id;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token!}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl,
    token: pool.token!,
    version: 'test-pool/1',
    activities: make({
      tenantId: tenant,
      modelFor: modelRegistry(poolStub.url),
      log: pino({ level: 'silent' }),
      repoFor,
      ...(name === 'capped' ? { maxOutputTokens: POOL_CAP } : {}),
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
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  platformStub = await startOllamaStub((model, n) => script(model, n));
  poolStub = await startOllamaStub((model, n) => script(model, n));
  stops.push(
    () => platformStub.close(),
    () => poolStub.close(),
  );
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'allowance');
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
        allowedModelRoutes: [FLAKY, STUB],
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
  const ref = `env:${tenantSecretPrefix(tenant)}ALLOWANCE_GH_TOKEN`;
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
        { url: 'https://github.com/acme/allowance' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [repoId, connection],
  );
  standIn = repoStandIn('acme', 'allowance', { 'README.md': '# allowance\n' });

  await startPool('current', createPoolActivities);
  await startPool('capped', createPoolActivities);
  await startPool('legacy', legacyActivities);
  const worker = await startTestWorker(db, taskQueue, modelRegistry(platformStub.url), {
    repoFor,
  });
  stops.push(() => worker.stop());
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

for (const path of ['platform', 'pool'] as const) {
  describe(`the remaining allowance is enforced on the call (${path}, ADR-0119)`, () => {
    it('step and fallback calls carry the allowance; an over-limit tool call starts nothing', async () => {
      const stub = () => (path === 'pool' ? poolStub : platformStub);
      const pullsBefore = standIn!.pulls.length;
      const commitsBefore = standIn!.commits.length;
      // Step 1 on the flaky route writes a file (400 tokens). Step 2: the flaky route is down,
      // the fallback answers with a valid tool call that takes the run to 1150 tokens.
      script = (model, n) => {
        if (model === 'flaky')
          return n === 0
            ? {
                toolCalls: [
                  { name: 'workspace_write', arguments: { path: `a-${path}.txt`, content: 'a' } },
                ],
                promptTokens: 300,
                completionTokens: 100,
              }
            : { status: 503 };
        return {
          toolCalls: [
            { name: 'workspace_write', arguments: { path: `b-${path}.txt`, content: 'b' } },
          ],
          promptTokens: 700,
          completionTokens: 50,
        };
      };
      const a = await agent(
        `allow-${path}`,
        ['workspace_write', 'workspace_read'],
        [FLAKY, STUB],
        path === 'pool' ? pools.current : null,
      );
      const taskId = await readyTask(`Allowance ${path}`, true);
      const r = await run(a, taskId);

      // The outgoing Ollama requests: the allowance as num_predict, sampling unchanged.
      const sent = stub().requests;
      expect(sent.map((x) => [x.model, x.options])).toEqual([
        ['flaky', { temperature: 0, seed: 7, num_predict: LIMIT }],
        ['flaky', { temperature: 0, seed: 7, num_predict: LIMIT - 400 }],
        ['stub', { temperature: 0, seed: 7, num_predict: LIMIT - 400 }],
      ]);
      // The other path's server got nothing.
      expect((path === 'pool' ? platformStub : poolStub).requests).toEqual([]);
      if (path === 'pool') {
        const jobs = await modelJobs(r.id);
        expect(jobs.map((j) => [j.input.route, j.input.maxOutputTokens, j.status])).toEqual([
          [FLAKY, LIMIT, 'completed'],
          [FLAKY, LIMIT - 400, 'completed'],
          [STUB, LIMIT - 400, 'completed'],
        ]);
      }

      // ADR-0102 still decides after the response: usage recorded, nothing of it executed.
      expect(r).toMatchObject({ state: 'failed', outcome: 'budget_exhausted', output: null });
      expect(r.failureReason).toBe(
        `token_limit_exceeded: the model's answer brought the run to 1150 tokens, over its limit of ${LIMIT}; none of its tool calls ran and nothing was published`,
      );
      expect(r.usage).toMatchObject({
        steps: 2,
        toolCalls: 1,
        promptTokens: 1000,
        completionTokens: 150,
      });
      const ev = await eventsOf(r.id);
      expect(count(ev, 'MODEL_COMPLETED')).toBe(2);
      expect(count(ev, 'MODEL_FALLBACK')).toBe(1);
      expect(count(ev, 'TOOL_REQUESTED')).toBe(1);
      expect(
        ev.filter((e) => e.type === 'TOOL_SUCCEEDED').map((e) => e.payload.path ?? e.payload.tool),
      ).toHaveLength(1);
      expect(JSON.stringify(ev)).not.toContain(`b-${path}.txt`);
      expect(
        await q(
          `SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'publication'`,
          [r.id],
        ),
      ).toEqual([]);
      expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toEqual([]);
      expect(
        await q(`SELECT 1 FROM pool_jobs WHERE run_id = $1 AND kind = 'publish'`, [r.id]),
      ).toEqual([]);
      expect(standIn!.pulls.length).toBe(pullsBefore);
      expect(standIn!.commits.length).toBe(commitsBefore);
    });
  });
}

describe('private pools (ADR-0119)', () => {
  it('a pool may enforce a smaller allowance than the platform sends', async () => {
    script = () => ({ content: 'Done.', promptTokens: 100, completionTokens: 20 });
    const a = await agent('allow-capped', ['task_details'], [STUB], pools.capped);
    const r = await run(a, await readyTask('Capped pool'));
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect((await modelJobs(r.id)).map((j) => j.input.maxOutputTokens)).toEqual([LIMIT]);
    expect(poolStub.requests.map((x) => x.options.num_predict)).toEqual([POOL_CAP]);
  });

  it('an older pool worker refuses the job before any model call; the run names it', async () => {
    script = () => ({ content: 'Done.' });
    const a = await agent('allow-legacy', ['task_details'], [STUB], pools.legacy);
    const r = await run(a, await readyTask('Legacy pool'));
    expect(r).toMatchObject({ state: 'failed', outcome: 'failed' });
    expect(r.failureReason).toMatch(
      /^PoolWorkerOutdated: pool_worker_outdated: the private worker is older than this platform and cannot enforce the run's output allowance, so it made no model call; upgrade the private worker/,
    );
    // Nothing reached a model; no usage, no answer, no tool.
    expect(poolStub.requests).toEqual([]);
    expect(platformStub.requests).toEqual([]);
    expect(r.usage).toMatchObject({ steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0 });
    const ev = await eventsOf(r.id);
    expect(count(ev, 'MODEL_COMPLETED')).toBe(0);
    expect(count(ev, 'TOOL_REQUESTED')).toBe(0);
    const jobs = await modelJobs(r.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'failed', error_type: 'PoolInputInvalid' });
    expect(jobs[0]!.input.maxOutputTokens).toBe(LIMIT);
  });
});

describe('planning (ADR-0119)', () => {
  it('a planning call and its fallback send the allowance through the Ollama adapter', async () => {
    script = (model) =>
      model === 'flaky'
        ? { status: 503 }
        : {
            content: JSON.stringify({ tasks: [{ key: 'one', title: 'The only task' }] }),
            promptTokens: 40,
            completionTokens: 60,
          };
    const planner = await agent('allow-planner', ['task_details'], [FLAKY, STUB], null);
    const objective = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Allowance objective' }, h)
          .expect(201)
      ).body,
    );
    const project = Project.parse(
      (await alice.get(`/v1/projects/${p.analyticsProject}`, h).expect(200)).body,
    );
    await alice
      .patch(
        `/v1/projects/${p.analyticsProject}`,
        { objectiveId: objective.id },
        ifm(project.version),
      )
      .expect(200);
    platformStub.reset();
    const created = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.analyticsProject, agentId: planner },
            h,
          )
          .expect(201)
      ).body,
    );
    let d = created;
    const until = Date.now() + 30_000;
    while (d.status === 'draft' || d.status === 'generating') {
      if (Date.now() > until) throw new Error(`draft still ${d.status}`);
      await new Promise((res) => setTimeout(res, 200));
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${created.id}`, h).expect(200)).body);
    }
    expect(d.status, d.failureReason ?? '').toBe('ready');
    expect(d.modelRoute).toBe(STUB);
    expect(platformStub.requests.map((x) => [x.model, x.options.num_predict])).toEqual([
      ['flaky', LIMIT],
      ['stub', LIMIT],
    ]);
    // Planning has no tools; the body is the adapter's exact serialization.
    expect(platformStub.requests.every((x) => x.tools.length === 0)).toBe(true);
  });
});

describe('the real local model stops at the allowance (ADR-0119)', () => {
  it.skipIf(!ollamaUp)(
    'qwen3:4b generates at most num_predict tokens',
    async () => {
      const adapter = new OllamaAdapter('qwen3:4b', OLLAMA);
      const res = await adapter.chat({
        messages: [{ role: 'user', content: 'Count from 1 to 200, separated by commas.' }],
        tools: [],
        timeoutMs: 120_000,
        maxOutputTokens: 8,
      });
      expect(res.completionTokens).toBeGreaterThan(0);
      expect(res.completionTokens).toBeLessThanOrEqual(8);
      expect(res.finishReason).toBe('length');
    },
    150_000,
  );
});

describe('workflow replay (ADR-0119)', () => {
  it('a pool-run history with a fallback recorded before the change replays unchanged', async () => {
    // Recorded with the round-14 workflow: plan, call, fallback call and record on a pool,
    // without an output allowance on the jobs.
    const file = fileURLToPath(
      new URL('../fixtures/histories/agent-run-pool-pre-output-allowance.json', import.meta.url),
    );
    const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    await Worker.runReplayHistory({ workflowsPath }, history, 'agent-run-pool-pre-allowance');
  });

  it('the earlier platform histories replay unchanged', async () => {
    for (const name of ['agent-run-pre-token-limit', 'agent-run-pre-content-filter']) {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      await Worker.runReplayHistory(
        { workflowsPath },
        JSON.parse(readFileSync(file, 'utf8')) as unknown,
        name,
      );
    }
  });

  it('the histories recorded here replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(4);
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
