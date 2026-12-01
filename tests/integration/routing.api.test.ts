import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  ModelEndpoint,
  ModelEndpointList,
  OperationsSummary,
} from '@aicos/contracts';
import { AGENT_RUNTIME_VERSION, OpenAICompatibleAdapter } from '@aicos/agent-runtime';
import { tenantSecretPrefix } from '@aicos/integrations';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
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
 * Task 6 (RUN-003, RUN-007..011, NFR-010, OPS-002): company model endpoints, cost budgets,
 * ordered/observed routing with policy-bound fallback, and the run's authorization context.
 * Real Temporal, real worker activities on the run-bound role, real OpenAI-compatible adapter
 * against a closed port (simulated outage) and a refusing local server; the scripted model only
 * makes answers deterministic. The live test against Ollama's OpenAI-compatible endpoint skips
 * with a visible reason when Ollama is down.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const ollamaUp = await fetch(`${OLLAMA}/api/version`).then(
  (r) => r.ok,
  () => false,
);

let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let model: ScriptedModel;
let refusing: Server;
let provider: Server;
const garbledCalls: number[] = [];
let closedPort: number;
const ids: Record<string, string> = {};
const taskQueue = `test-routing-${randomUUID()}`;
const registry = modelRegistry(OLLAMA);

const ROUTES = {
  priced: 'openai-compatible:priced:scripted',
  down: 'openai-compatible:down:qwen3:4b',
  refuse: 'openai-compatible:refuse:m',
  local: 'openai-compatible:local:qwen3:4b',
  scripted: 'test:scripted',
  garbled: 'openai-compatible:garbled:m',
  noUsagePriced: 'openai-compatible:nousage-priced:m',
  noUsageFree: 'openai-compatible:nousage-free:m',
  missing: 'openai-compatible:missing:m',
};

async function readyTask(title: string, repositoryId: string | null = null): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${p.analyticsProject}/tasks`,
      {
        title,
        description: 'Answer briefly.',
        acceptanceCriteria: ['One sentence'],
        repositoryId,
      },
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

async function agent(slug: string, modelRoutes: string[]): Promise<string> {
  const created = (
    await rustAlice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          // /no_think: qwen3's reasoning can outrun the per-call output allowance (ADR-0119), which
          // is a correct incomplete-answer failure (ADR-0097) but makes the live checks flaky.
          instructions: 'Answer in one short sentence. /no_think',
          allowedTools: ['task_details'],
          modelRoutes,
        },
        h,
      )
      .expect(201)
  ).body;
  const got = await rustAlice.get(`/v1/agents/${created.id}`, h).expect(200);
  expect(got.body).toEqual(created);
  const listed = await rustAlice.get(`/v1/companies/${p.company}/agents`, h).expect(200);
  expect(listed.body.items).toContainEqual(created);
  return created.id;
}

async function run(
  agentId: string,
  repositoryId: string | null = null,
  taskTitle = `Task ${randomUUID().slice(0, 8)}`,
) {
  const taskId = await readyTask(taskTitle, repositoryId);
  const preview = await compareApiRead(
    rustAlice,
    alice,
    `/v1/tasks/${taskId}/run-preview?agentId=${agentId}`,
    h,
  );
  const r = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202);
  if (r.body.routing === 'observed') expect(r.body.modelRoutes).toEqual(preview.modelRoutes);
  return AgentRun.parse(r.body);
}

const finished = async (id: string, timeoutMs = 60_000) => {
  const migrated = await waitForRun(
    rustAlice,
    h['X-Tenant-Id']!,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    timeoutMs,
  );
  const original = await alice.get(`/v1/agent-runs/${id}`, h).expect(200);
  expect(migrated).toEqual(original.body);
  return AgentRun.parse(migrated);
};

async function putPolicy(over: Record<string, unknown>) {
  const cur = ExecutionPolicy.parse(
    (await rustAlice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  const body = {
    allowedTools: cur.allowedTools,
    allowedModelRoutes: cur.allowedModelRoutes,
    maxSteps: cur.maxSteps,
    maxToolCalls: cur.maxToolCalls,
    maxTotalTokens: cur.maxTotalTokens,
    maxDurationSeconds: cur.maxDurationSeconds,
    maxCostMicros: cur.maxCostMicros,
    routing: cur.routing,
    sandboxNetwork: cur.sandboxNetwork,
  };
  const version = cur.version;
  const path = `/v1/companies/${p.company}/execution-policy`;
  const headers = { ...h, 'If-Match': `"${version}"` };
  const saved =
    version === 0
      ? await Promise.all(
          [rustAlice, alice].map((who) => who.put(path, { ...body, ...over }, headers)),
        )
      : [await rustAlice.put(path, { ...body, ...over }, headers).expect(200)];
  if (version === 0) expect(saved.map((r) => r.status).sort()).toEqual([200, 412]);
  const dto = ExecutionPolicy.parse(saved.find((r) => r.status === 200)!.body);
  for (const who of [rustAlice, alice])
    expect((await who.get(path, h).expect(200)).body).toEqual(dto);
  return dto;
}

const endpoint = (body: Record<string, unknown>, who = rustAlice, headers = h) =>
  who.post(`/v1/companies/${p.company}/model-endpoints`, body, headers);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route, ctx) =>
    // TEST-ONLY: the scripted model serves `test:scripted` and the `priced` endpoint (charged at
    // the endpoint's price by the worker); every other route uses the production registry.
    route === ROUTES.scripted || route === ROUTES.priced ? model : registry(route, ctx),
  );
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'routing-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'routing-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // A port nothing listens on (simulated provider outage) and a server that refuses (401).
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  refusing = createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"invalid api key"}');
  }).listen(0, '127.0.0.1');
  await new Promise((r) => refusing.once('listening', r));
  const refusePort = (refusing.address() as AddressInfo).port;
  // A local OpenAI-compatible server whose answers show provider defects the adapter must
  // surface: garbled tool-call arguments, and responses without token usage.
  provider = createServer((req, res) => {
    const json = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const usage = { prompt_tokens: 10, completion_tokens: 2 };
    if (req.url?.startsWith('/garbled/')) {
      garbledCalls.push(Date.now());
      return json(
        garbledCalls.length === 1
          ? {
              choices: [
                {
                  message: {
                    content: '',
                    tool_calls: [
                      { id: 'g1', function: { name: 'task_details', arguments: '{oops' } },
                    ],
                  },
                },
              ],
              usage,
            }
          : { choices: [{ message: { content: 'Done after the refusal.' } }], usage },
      );
    }
    return json({ choices: [{ message: { content: 'No usage reported.' } }] });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => provider.once('listening', r));
  const providerPort = (provider.address() as AddressInfo).port;

  for (const [alias, baseUrl, prompt, completion] of [
    ['priced', 'http://127.0.0.1:9/v1', 1000, 5000],
    ['down', `http://127.0.0.1:${closedPort}/v1`, 0, 0],
    ['refuse', `http://127.0.0.1:${refusePort}/v1`, 0, 0],
    ['local', `${OLLAMA}/v1`, 0, 0],
    ['garbled', `http://127.0.0.1:${providerPort}/garbled/v1`, 0, 0],
    ['nousage-priced', `http://127.0.0.1:${providerPort}/nousage/v1`, 1000, 1000],
    ['nousage-free', `http://127.0.0.1:${providerPort}/nousage/v1`, 0, 0],
  ] as const) {
    const params = {
      alias,
      baseUrl,
      pricePer1kPromptMicros: prompt,
      pricePer1kCompletionMicros: completion,
    };
    const headers = { ...h, 'Idempotency-Key': randomUUID() };
    const created = await endpoint(params, rustAlice, headers).expect(201);
    const replay = await endpoint(params, alice, headers).expect(201);
    expect(replay.body).toEqual(created.body);
    ids[alias] = ModelEndpoint.parse(created.body).id;
  }
  await putPolicy({
    allowedTools: ['task_details'],
    allowedModelRoutes: [
      ROUTES.priced,
      ROUTES.down,
      ROUTES.refuse,
      ROUTES.local,
      ROUTES.scripted,
      ROUTES.garbled,
      ROUTES.noUsagePriced,
      ROUTES.noUsageFree,
      ROUTES.missing,
    ],
    maxSteps: 10,
    maxToolCalls: 10,
    maxTotalTokens: 100_000,
    maxDurationSeconds: 240,
    maxCostMicros: 1_000_000,
  });
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await stopNative(native?.child);
  refusing?.close();
  provider?.close();
  await api?.close();
  await db?.drop();
});

describe('model endpoints (RUN-007)', () => {
  it('lists, reads with an ETag and updates with If-Match (428/412)', async () => {
    const list = ModelEndpointList.parse(
      (await rustAlice.get(`/v1/companies/${p.company}/model-endpoints`, h).expect(200)).body,
    );
    expect(list.items.map((e) => e.alias)).toEqual([
      'down',
      'garbled',
      'local',
      'nousage-free',
      'nousage-priced',
      'priced',
      'refuse',
    ]);
    const got = await rustAlice.get(`/v1/model-endpoints/${ids.priced}`, h).expect(200);
    expect((await alice.get(`/v1/model-endpoints/${ids.priced}`, h).expect(200)).body).toEqual(
      got.body,
    );
    expect(got.headers.etag).toBe('"1"');
    expect(ModelEndpoint.parse(got.body)).toMatchObject({
      routePrefix: 'openai-compatible:priced:',
      pricePer1kPromptMicros: 1000,
      pricePer1kCompletionMicros: 5000,
      credentialRef: null,
    });
    await rustAlice
      .patch(`/v1/model-endpoints/${ids.priced}`, { pricePer1kPromptMicros: 1000 }, h)
      .expect(428);
    await rustAlice
      .patch(
        `/v1/model-endpoints/${ids.priced}`,
        { pricePer1kPromptMicros: 1000 },
        { ...h, 'If-Match': '"7"' },
      )
      .expect(412);
    const ref = `env:${tenantSecretPrefix(h['X-Tenant-Id']!)}LLM_KEY`;
    const upd = await rustAlice
      .patch(
        `/v1/model-endpoints/${ids.priced}`,
        { credentialRef: ref },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(200);
    expect(upd.body).toMatchObject({ credentialRef: ref, version: 2 });
    await rustAlice
      .patch(
        `/v1/model-endpoints/${ids.priced}`,
        { credentialRef: null },
        { ...h, 'If-Match': '"2"' },
      )
      .expect(200);
  });

  it('rejects a non-https remote base URL and a secret reference outside the tenant namespace', async () => {
    const base = { pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 };
    for (const baseUrl of [
      'http://api.example.com/v1',
      'http://10.1.2.3:11434/v1',
      'ftp://example.com',
    ]) {
      const r = await endpoint({ alias: 'remote', baseUrl, ...base }).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    const ref = await endpoint({
      alias: 'remote',
      baseUrl: 'https://api.example.com/v1',
      credentialRef: 'env:OPENAI_API_KEY',
      ...base,
    }).expect(400);
    expect(ref.body.errors).toEqual([
      { path: 'credentialRef', message: 'reference not permitted for this organization' },
    ]);
    await endpoint({ alias: 'priced', baseUrl: 'https://x.example/v1', ...base }).expect(409);
  });

  it('is invisible across tenants (404) and managed only by policy managers (403)', async () => {
    const rustBob = client(native.publicUrl, 'bob@beta.test');
    const rustDave = client(native.publicUrl, 'dave@alpha.test');
    await rustBob.get(`/v1/model-endpoints/${ids.priced}`, bh).expect(404);
    await rustBob
      .patch(
        `/v1/model-endpoints/${ids.priced}`,
        { pricePer1kPromptMicros: 0 },
        { ...bh, 'If-Match': '"3"' },
      )
      .expect(404);
    await rustBob.get(`/v1/companies/${p.company}/model-endpoints`, bh).expect(404);
    await endpoint(
      {
        alias: 'bobs',
        baseUrl: 'https://x.example/v1',
        pricePer1kPromptMicros: 0,
        pricePer1kCompletionMicros: 0,
      },
      rustBob,
      bh,
    ).expect(404);
    // A member reads but cannot create or change endpoints.
    await rustDave.get(`/v1/model-endpoints/${ids.priced}`, h).expect(200);
    await endpoint(
      {
        alias: 'mine',
        baseUrl: 'https://x.example/v1',
        pricePer1kPromptMicros: 0,
        pricePer1kCompletionMicros: 0,
      },
      rustDave,
    ).expect(403);
    await rustDave
      .patch(
        `/v1/model-endpoints/${ids.priced}`,
        { pricePer1kPromptMicros: 0 },
        { ...h, 'If-Match': '"3"' },
      )
      .expect(403);
  });
});

describe('cost budget (RUN-003, OPS-002)', () => {
  it('charges the endpoint price and shows cost next to tokens', async () => {
    // Each step: 100 prompt tokens at 1000 + 20 completion tokens at 5000 per 1k = 200 µ$.
    model = new ScriptedModel((step) =>
      step < 2 ? { toolCalls: [call('task_details')] } : { content: 'Done.' },
    );
    const r = await run(await agent('spender', [ROUTES.priced]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('completed_unverified');
    expect(done.usage).toMatchObject({ steps: 3, costMicros: 600 });
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.filter((e) => e.type === 'MODEL_COMPLETED').map((e) => e.payload.costMicros)).toEqual(
      [200, 200, 200],
    );
    const ops = OperationsSummary.parse(
      (await alice.get(`/v1/tenants/${h['X-Tenant-Id']}/operations`, h).expect(200)).body,
    );
    const analytics = ops.usageByProject.find((u) => u.projectId === p.analyticsProject);
    expect(analytics?.costMicros).toBeGreaterThanOrEqual(600);
  });

  it('refuses a paid call whose upper bound does not fit the cost budget, before sending (ADR-0088)', async () => {
    await putPolicy({ maxCostMicros: 500 });
    try {
      model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
      const r = await run(await agent('over-budget', [ROUTES.priced]));
      expect(r.limits.maxCostMicros).toBe(500);
      const done = await finished(r.id);
      expect(done.outcome).toBe('budget_exhausted');
      expect(done.failureReason).toMatch(/left of this run's cost budget/);
      expect(model.calls).toBe(0);
      expect(done.usage).toMatchObject({ steps: 0, costMicros: 0 });
    } finally {
      await putPolicy({ maxCostMicros: 1_000_000 });
    }
  });
});

describe('routing and fallback (RUN-008, NFR-010)', () => {
  it('falls back once to the next allowed route when the provider is unreachable, and says so', async () => {
    model = new ScriptedModel(() => ({ content: 'Blue.' }));
    const r = await run(await agent('fallback', [ROUTES.down, ROUTES.scripted]));
    expect(r.modelRoutes).toEqual([ROUTES.down, ROUTES.scripted]);
    const done = await finished(r.id);
    expect(done.outcome).toBe('completed_unverified');
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    const fb = ev.filter((e) => e.type === 'MODEL_FALLBACK');
    expect(fb).toHaveLength(1);
    expect(fb[0]!.payload).toMatchObject({
      from: ROUTES.down,
      to: ROUTES.scripted,
      reason: expect.stringMatching(/unreachable/),
    });
    expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload.route).toBe(ROUTES.scripted);
    const stats = await db.su.query<{ route: string; ok: boolean; error: string | null }>(
      `SELECT route, ok, error FROM model_call_stats WHERE run_id = $1 ORDER BY created_at`,
      [r.id],
    );
    expect(stats.rows).toEqual([
      { route: ROUTES.down, ok: false, error: expect.stringMatching(/unreachable/) },
      { route: ROUTES.scripted, ok: true, error: null },
    ]);
  });

  it('never falls back to a route the policy does not allow', async () => {
    model = new ScriptedModel(() => ({ content: 'should not be reached' }));
    const r = await run(await agent('no-escape', [ROUTES.down, 'ollama:not-allowed']));
    const done = await finished(r.id, 90_000);
    expect(done.outcome).toBe('failed');
    expect(done.failureReason).toMatch(/unreachable/);
    expect(model.calls).toBe(0);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.some((e) => e.type === 'MODEL_FALLBACK')).toBe(false);
    expect(ev.find((e) => e.type === 'MODEL_FAILED')?.payload).toMatchObject({
      route: ROUTES.down,
      fallback: 'the next route ollama:not-allowed is not allowed by the execution policy',
    });
  });

  it('never falls back when the provider refuses the request (4xx)', async () => {
    model = new ScriptedModel(() => ({ content: 'should not be reached' }));
    const r = await run(await agent('refused', [ROUTES.refuse, ROUTES.scripted]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('failed');
    expect(done.failureReason).toMatch(/returned 401/);
    expect(model.calls).toBe(0);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.some((e) => e.type === 'MODEL_FALLBACK')).toBe(false);
  });

  it('refuses a run whose preferred route the policy does not allow', async () => {
    const id = await agent('disallowed', ['ollama:not-allowed', ROUTES.scripted]);
    const taskId = await readyTask('Disallowed preferred route');
    const res = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: id }, h).expect(409);
    expect(res.body.detail).toMatch(/ollama:not-allowed is not allowed/);
  });

  it('orders allowed routes by observed success, latency and cost of the same company only', async () => {
    const a = await agent('observer', [ROUTES.scripted, ROUTES.priced, 'ollama:unsampled']);
    // History: the scripted route fails half the time here; priced always answers. Another
    // company of the same tenant has the opposite history, which must not count.
    const anyRun = (
      await db.su.query<{ id: string }>(`SELECT id FROM agent_runs WHERE company_id = $1 LIMIT 1`, [
        p.company,
      ])
    ).rows[0]!.id;
    const other = await seedPortfolio(alice, h['X-Tenant-Id']!, 'second');
    const otherRun = await db.su.query<{ id: string }>(
      `WITH ag AS (
         INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,'stats-agent','S','E','x',$3,ARRAY['test:scripted'],gen_random_uuid()) RETURNING id),
       tk AS (
         INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by)
         VALUES ($1,$2,$4,'T',gen_random_uuid()) RETURNING id)
       INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       SELECT $1,$2,$4,tk.id,ag.id,1,$3,'test','scripted','x','wf-stats','{}','{}',gen_random_uuid(),'succeeded','completed_unverified',now() FROM ag, tk
       RETURNING id`,
      [h['X-Tenant-Id'], other.company, `sha256:${'a'.repeat(64)}`, other.analyticsProject],
    );
    const stat = (company: string, runId: string, route: string, ok: boolean, latency: number) =>
      db.su.query(
        `INSERT INTO model_call_stats (tenant_id, company_id, run_id, route, ok, latency_ms, cost_micros, error)
         VALUES ($1,$2,$3,$4,$5,$6,0,$7)`,
        [h['X-Tenant-Id'], company, runId, route, ok, latency, ok ? null : 'down'],
      );
    for (let i = 0; i < 10; i++) {
      await stat(p.company, anyRun, ROUTES.scripted, i % 2 === 0, 10);
      await stat(p.company, anyRun, ROUTES.priced, true, 50);
      await stat(other.company, otherRun.rows[0]!.id, ROUTES.priced, false, 1);
    }
    await putPolicy({ routing: 'observed' });
    model = new ScriptedModel(() => ({ content: 'Fine.' }));
    const r = await run(a);
    expect(r.routing).toBe('observed');
    // 'ollama:unsampled' is not allowed (dropped); priced outranks scripted on success rate.
    expect(r.modelRoutes).toEqual([ROUTES.priced, ROUTES.scripted]);
    expect(`${r.modelProvider}:${r.modelId}`).toBe(ROUTES.priced);
    await finished(r.id);
    await putPolicy({ routing: 'ordered' });
  });
});

describe('provider defects are visible, never papered over (review fix round 1)', () => {
  it('refuses a tool call with garbled arguments (TOOL_REJECTED) and lets the run continue', async () => {
    const r = await run(await agent('garbled', [ROUTES.garbled]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('completed_unverified');
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.find((e) => e.type === 'TOOL_REJECTED')?.payload).toMatchObject({
      tool: 'task_details',
      reason: 'the tool-call arguments are not valid JSON',
    });
    expect(ev.some((e) => e.type === 'TOOL_SUCCEEDED')).toBe(false);
  });

  it('fails a priced route that reports no usage instead of charging nothing', async () => {
    const r = await run(await agent('unmetered', [ROUTES.noUsagePriced, ROUTES.scripted]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('failed');
    expect(done.failureReason).toMatch(/no token usage/);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.find((e) => e.type === 'MODEL_FAILED')?.payload).toMatchObject({
      route: ROUTES.noUsagePriced,
      error: expect.stringMatching(/no token usage/),
    });
    expect(ev.some((e) => e.type === 'MODEL_FALLBACK')).toBe(false);
  });

  it('records that a free route reported no usage', async () => {
    const r = await run(await agent('free-unreported', [ROUTES.noUsageFree]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('completed_unverified');
    expect(done.usage.costMicros).toBe(0);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload).toMatchObject({
      usageReported: false,
      costMicros: 0,
    });
  });

  it('records why a fallback target cannot be used before failing', async () => {
    model = new ScriptedModel(() => ({ content: 'should not be reached' }));
    const r = await run(await agent('no-target', [ROUTES.down, ROUTES.missing]));
    const done = await finished(r.id);
    expect(done.outcome).toBe('failed');
    expect(model.calls).toBe(0);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(ev.some((e) => e.type === 'MODEL_FALLBACK')).toBe(false);
    expect(ev.find((e) => e.type === 'MODEL_FAILED')?.payload).toMatchObject({
      route: ROUTES.down,
      fallback: expect.stringMatching(/next route openai-compatible:missing:m cannot be used/),
    });
  });

  it('refuses loopback endpoints when ALLOW_LOOPBACK_MODEL_ENDPOINTS is false', async () => {
    const strict = await startRustApi(db, { env: { ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'false' } });
    try {
      const client = await strict.as('alice@alpha.test');
      const base = { pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 };
      const r = await client
        .post(
          `/v1/companies/${p.company}/model-endpoints`,
          { alias: 'loop', baseUrl: 'http://127.0.0.1:11434/v1', ...base },
          h,
        )
        .expect(400);
      expect(r.body.code).toBe('validation_failed');
      expect(r.body.detail).toMatch(/Loopback model endpoints are disabled/);
      await client
        .patch(
          `/v1/model-endpoints/${ids.priced}`,
          { baseUrl: 'http://localhost:8000/v1' },
          { ...h, 'If-Match': '"3"' },
        )
        .expect(400);
    } finally {
      await strict.close();
    }
  });
});

describe('authorization context (RUN-010, RUN-011)', () => {
  it('records only the repository connection and project-owned grants, plus versions', async () => {
    const t = h['X-Tenant-Id']!;
    const q = async (text: string, params: unknown[]) =>
      (await db.su.query<{ id: string }>(`${text} RETURNING id`, params)).rows[0]!.id;
    const conn = await q(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, account_login, last_verified_at, created_by)
       VALUES ($1,$2,'github','GH',$3,'active','acme',now(),gen_random_uuid())`,
      [t, p.company, `env:${tenantSecretPrefix(t)}GH`],
    );
    const unrelated = await q(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, account_login, last_verified_at, created_by)
       VALUES ($1,$2,'github','Other',$3,'active','acme',now(),gen_random_uuid())`,
      [t, p.company, `env:${tenantSecretPrefix(t)}GH2`],
    );
    const repo = await q(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by, connection_id)
       VALUES ($1,$2,$3,'github','acme','insights','manual','https://github.com/acme/insights',gen_random_uuid(),$4)`,
      [t, p.company, p.analyticsApp, conn],
    );
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const grant = (consumer: string, status: string, expires: string | null) =>
      q(
        `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id, interface_id, environment, operations, justification, status, requested_by, decided_by, decided_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,'staging',ARRAY['GET /orders'],'reporting',$6,gen_random_uuid(),
                 CASE WHEN $6 = 'requested' THEN NULL ELSE gen_random_uuid() END,
                 CASE WHEN $6 = 'requested' THEN NULL ELSE now() END,$7)`,
        [t, p.company, consumer, p.commerceApp, p.ordersInterface, status, expires],
      );
    // An application of another project (the commerce team) consuming the same interface.
    const otherApp = await q(
      `INSERT INTO applications (tenant_id, company_id, product_id, owning_project_id, slug, name)
       SELECT tenant_id, company_id, product_id, owning_project_id, 'checkout', 'Checkout'
       FROM applications WHERE id = $1`,
      [p.commerceApp],
    );
    const mine = await grant(p.analyticsApp, 'approved', later);
    await grant(p.analyticsApp, 'requested', null);
    await grant(p.analyticsApp, 'approved', new Date(Date.now() - 60_000).toISOString());
    await grant(otherApp, 'approved', later);
    const policy = ExecutionPolicy.parse(
      (await rustAlice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
    );
    model = new ScriptedModel(() => ({ content: 'Done.' }));
    const r = await run(await agent('scoped', [ROUTES.scripted]), repo);
    expect(r.authzCtx).toEqual({
      policyVersion: policy.version,
      tools: ['task_details'],
      connectionIds: [conn],
      grantIds: [mine],
    });
    expect(r.authzCtx.connectionIds).not.toContain(unrelated);
    expect(r.adapterVersion).toBe('pending');
    const done = await finished(r.id);
    expect(done.adapterVersion).toBe(AGENT_RUNTIME_VERSION);
    expect(done.adapterId).toBe('scripted-test@1');
    const ev = await events(alice, t, r.id);
    expect(ev[0]?.payload.authz).toEqual(r.authzCtx);
    expect(ev[1]?.payload).toMatchObject({ adapterVersion: AGENT_RUNTIME_VERSION });
  });
});

describe.skipIf(!ollamaUp)("live: Ollama's OpenAI-compatible endpoint", () => {
  it('answers through the adapter, with tool definitions', { timeout: 180_000 }, async () => {
    const a = new OpenAICompatibleAdapter('qwen3:4b', `${OLLAMA}/v1`, {
      promptPer1kMicros: 0,
      completionPer1kMicros: 0,
    });
    const res = await a.chat({
      messages: [
        { role: 'system', content: 'Use the tool when asked to look something up.' },
        { role: 'user', content: 'Look up the details of your task with the task_details tool.' },
      ],
      tools: [
        {
          name: 'task_details',
          description: 'Read the task you are working on.',
          parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
      ],
      timeoutMs: 170_000,
    });
    expect(res.promptTokens).toBeGreaterThan(0);
    expect(res.content.length + res.toolCalls.length).toBeGreaterThan(0);
  });

  it('falls back from a closed port to Ollama in a real run', { timeout: 300_000 }, async () => {
    const r = await run(
      await agent('live-fallback', [ROUTES.down, ROUTES.local]),
      null,
      'Confirm availability by replying with the single word Ready. /no_think',
    );
    const done = await finished(r.id, 280_000);
    const ev = await events(alice, h['X-Tenant-Id']!, r.id);
    expect(done.outcome, JSON.stringify(ev.slice(-3))).toBe('completed_unverified');
    expect(ev.find((e) => e.type === 'MODEL_FALLBACK')?.payload).toMatchObject({
      from: ROUTES.down,
      to: ROUTES.local,
    });
    expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload.route).toBe(ROUTES.local);
  });
});

describe('review outcomes steer observed routing (RUN-009, ADR-0034 amendment)', () => {
  async function review(taskId: string, to: 'accepted' | 'ready') {
    const t = await alice.get(`/v1/tasks/${taskId}`, h).expect(200);
    expect(t.body.task.state).toBe('in_review');
    // Alice created the task; dave, who may also review here, reviews it (ADR-0061).
    await dave
      .post(
        `/v1/tasks/${taskId}/transitions`,
        { to, reason: to === 'accepted' ? 'good' : 'needs more work' },
        { ...h, 'If-Match': `"${t.body.task.version}"` },
      )
      .expect(200);
  }
  async function reviewed(routes: string[], to: 'accepted' | 'ready') {
    const r = await run(await agent(`rv-${randomUUID().slice(0, 8)}`, routes));
    await finished(r.id);
    await review(r.taskId, to);
    return r;
  }
  const outcomes = (company: string) =>
    db.su
      .query<{ route: string; outcome: string }>(
        `SELECT route, outcome FROM model_quality_stats WHERE company_id = $1 ORDER BY created_at`,
        [company],
      )
      .then((q) => q.rows);

  it('records accepted and rework against the route that served the run, fallback included', async () => {
    model = new ScriptedModel(() => ({ content: 'Fine.' }));
    await reviewed([ROUTES.down, ROUTES.scripted], 'accepted');
    await reviewed([ROUTES.scripted], 'ready');
    const rows = await outcomes(p.company);
    expect(rows.slice(-2)).toEqual([
      { route: ROUTES.scripted, outcome: 'accepted' },
      { route: ROUTES.scripted, outcome: 'rework' },
    ]);
    expect(rows.some((x) => x.route === ROUTES.down)).toBe(false);
  });

  it('reorders the next run after enough reviews, and ignores another company', async () => {
    await putPolicy({ routing: 'observed' });
    model = new ScriptedModel(() => ({ content: 'Fine.' }));
    const both = await agent('reviewed-pair', [ROUTES.priced, ROUTES.scripted]);
    // Call statistics favour nothing in particular yet: priced is the configured first route.
    expect((await run(both)).modelRoutes).toEqual([ROUTES.priced, ROUTES.scripted]);
    // Five reviewed runs each: priced is sent back, scripted accepted (one scripted rework
    // and one acceptance were already recorded above).
    for (let i = 0; i < 5; i++) await reviewed([ROUTES.priced], 'ready');
    for (let i = 0; i < 4; i++) await reviewed([ROUTES.scripted], 'accepted');
    const next = await run(both);
    expect(next.modelRoutes).toEqual([ROUTES.scripted, ROUTES.priced]);
    await finished(next.id);

    // Another company of the same tenant loves the route this company dislikes: not counted.
    const other = await seedPortfolio(alice, h['X-Tenant-Id']!, 'third');
    for (let i = 0; i < 10; i++) {
      const rid = (
        await db.su.query<{ id: string }>(
          `WITH ag AS (
             INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
             VALUES ($1,$2,$5,'S','E','x',$3,ARRAY['test:scripted'],gen_random_uuid()) RETURNING id),
           tk AS (
             INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by)
             VALUES ($1,$2,$4,'T',gen_random_uuid()) RETURNING id)
           INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
           SELECT $1,$2,$4,tk.id,ag.id,1,$3,'test','scripted','x',$6,'{}','{}',gen_random_uuid(),'succeeded','completed_unverified',now() FROM ag, tk
           RETURNING id`,
          [
            h['X-Tenant-Id'],
            other.company,
            `sha256:${'a'.repeat(64)}`,
            other.analyticsProject,
            `qa-${i}-${randomUUID().slice(0, 6)}`,
            `wf-${randomUUID()}`,
          ],
        )
      ).rows[0]!.id;
      await db.su.query(
        `INSERT INTO model_quality_stats (tenant_id, company_id, run_id, route, outcome, reviewed_by)
         VALUES ($1,$2,$3,$4,'accepted',gen_random_uuid())`,
        [h['X-Tenant-Id'], other.company, rid, ROUTES.priced],
      );
    }
    const again = await run(both);
    expect(again.modelRoutes).toEqual([ROUTES.scripted, ROUTES.priced]);
    await finished(again.id);
    await putPolicy({ routing: 'ordered' });
  });

  it('only the first verdict on a run counts: a later review of the same run is ignored', async () => {
    model = new ScriptedModel(() => ({ content: 'Fine.' }));
    const r = await reviewed([ROUTES.scripted], 'ready');
    // Back in review without a new run (the same run's work is looked at again), then accepted.
    for (const s of ['running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [r.taskId, s]);
    await review(r.taskId, 'accepted');
    const rows = await db.su.query<{ outcome: string }>(
      `SELECT outcome FROM model_quality_stats WHERE run_id = $1`,
      [r.id],
    );
    expect(rows.rows).toEqual([{ outcome: 'rework' }]);
  });
});
