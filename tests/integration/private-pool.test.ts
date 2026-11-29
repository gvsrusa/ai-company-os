import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  WorkerPool,
  WorkerPoolIssued,
  WorkerPoolJob,
  WorkerPoolList,
} from '@aicos/contracts';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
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
 * RUN-012: private outbound-only worker pools over the HTTPS job protocol (ADR-0046). Real
 * PostgreSQL, Keycloak tokens, Temporal and platform worker (aicos_worker role, production model
 * registry only). The private worker is started as a SEPARATE OS PROCESS
 * (`apps/worker/src/private-main.ts`) without any database URL, envelope key or Temporal
 * setting; it leases its pool's jobs over HTTP(S) and serves the run's model step with its
 * TEST-ONLY scripted model (AICOS_PRIVATE_POOL_TEST_MODEL), and, when Ollama is up, with real
 * local inference.
 *
 * In-process pool clients (the same HTTPS job loop and pool activities) cover what a separate
 * process cannot make deterministic: a pool that returns malformed data, and a coding run whose
 * repository host is a local in-memory stand-in for the GitHub API. The job endpoints are also
 * driven directly (a "pool" made of plain HTTP requests) for the access-control cases.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const ollamaUp = await fetch(`${OLLAMA}/api/tags`).then(
  async (r) =>
    r.ok &&
    ((await r.json()) as { models: { name: string }[] }).models.some((m) => m.name === 'qwen3:4b'),
  () => false,
);
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PRIVATE_ANSWER = 'Answer from the private pool.';

let db: TestDatabase;
let api: TestApi;
let apiUrl: string;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const taskQueue = `test-pool-platform-${randomUUID()}`;
const ids: Record<string, string> = {};
const stops: (() => Promise<void>)[] = [];
let processWorker: ReturnType<typeof startPrivateWorker> | undefined;

async function readyTask(title: string, repositoryId: string | null = null): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${repositoryId ? p.commerceProject : p.analyticsProject}/tasks`,
      { title, description: 'Answer briefly.', acceptanceCriteria: ['One sentence'], repositoryId },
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

async function agent(
  slug: string,
  modelRoutes: string[],
  workerPoolId: string | null,
  allowedTools = ['task_details'],
) {
  const r = await alice
    .post(
      `/v1/companies/${p.company}/agents`,
      {
        slug,
        name: slug,
        roleTitle: 'Analyst',
        instructions: 'Answer in one short sentence.',
        allowedTools,
        modelRoutes,
        workerPoolId,
      },
      h,
    )
    .expect(201);
  return r.body.id as string;
}

async function createPool(name: string) {
  return WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
}

const heartbeat = (token: string, version = 'test-pool/1') =>
  api.anon.post('/v1/worker-pools/heartbeat', { version }).set('Authorization', `Bearer ${token}`);

const finished = (id: string, timeoutMs = 60_000) =>
  waitForRun(
    alice,
    h['X-Tenant-Id']!,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    timeoutMs,
  ).then((r) => AgentRun.parse(r));

/** A pool worker inside the test process: the real HTTPS job loop, no database, no Temporal. */
function inProcessPool(token: string, activities: ReturnType<typeof createPoolActivities>) {
  const client = createPoolClient({
    apiUrl,
    token,
    version: 'test-pool/1',
    activities,
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = client.run();
  stops.push(async () => {
    client.stop();
    await running;
  });
}

const lease = (token: string, waitSeconds = 0) =>
  api.anon
    .post('/v1/worker-pools/jobs/lease', { version: 'test-pool/1', waitSeconds })
    .set('Authorization', `Bearer ${token}`);

/** Leases the pool's next job, waiting for the workflow to dispatch it. */
async function leaseNext(token: string, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = await lease(token, 2);
    if (r.status === 200) return WorkerPoolJob.parse(r.body);
    expect(r.status).toBe(204);
    if (Date.now() > until) throw new Error('no job was dispatched to the pool');
  }
}

const answer = (token: string, jobId: string, body: Record<string, unknown>) =>
  api.anon
    .post(`/v1/worker-pools/jobs/${jobId}/result`, body)
    .set('Authorization', `Bearer ${token}`);

const scriptedOutcome = (content: string) => ({
  ok: true,
  adapter: { id: 'scripted-test@1', provider: 'test', model: 'scripted' },
  response: { content, toolCalls: [], promptTokens: 3, completionTokens: 2, durationMs: 1 },
  latencyMs: 1,
});

async function startPoolRun(slug: string, poolId: string) {
  const agentId = await agent(slug, ['test:scripted'], poolId);
  const taskId = await readyTask(`${slug} task`);
  return AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
}

/** The separate private worker process: an environment built from scratch (no database URL). */
function startPrivateWorker(token: string, extra: Record<string, string> = {}) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(ROOT, 'apps/worker/src/private-main.ts')],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        NODE_ENV: 'test',
        PRIVATE_POOL_TOKEN: token,
        AICOS_API_URL: apiUrl,
        OLLAMA_URL: OLLAMA,
        WORKER_HEALTH_PORT: String(20_000 + Math.floor(Math.random() * 20_000)),
        HEARTBEAT_INTERVAL_SECONDS: '5',
        // TEST-ONLY scripted answer for the `test:scripted` route (refused in production).
        AICOS_PRIVATE_POOL_TEST_MODEL: `scripted:${PRIVATE_ANSWER}`,
        LOG_LEVEL: 'info',
        ...extra,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<number | null>((res) => child.once('exit', (code) => res(code)));
  return { child, exited, output: () => output };
}

async function waitOnline(poolId: string, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const r = WorkerPool.parse((await alice.get(`/v1/worker-pools/${poolId}`, h).expect(200)).body);
    if (r.online) return r;
    if (Date.now() > until) throw new Error('pool did not come online');
    await new Promise((res) => setTimeout(res, 250));
  }
}

async function putPolicy(over: Record<string, unknown>) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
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
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      { ...body, ...over },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  // The platform worker has no scripted model: `test:scripted` can only be served by a pool.
  worker = await startTestWorker(db, taskQueue, modelRegistry(OLLAMA));
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'pool-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'pool-other');
  ids.bobCompany = (await seedPortfolio(bob, bobTenant, 'other')).company;
  bh = { 'X-Tenant-Id': bobTenant };
  await putPolicy({
    allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
    allowedModelRoutes: ['test:scripted', 'ollama:qwen3:4b'],
    maxSteps: 6,
    maxToolCalls: 6,
  });
});

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('worker pools API', () => {
  it('issues a one-time token and a generated queue; never stores or replays the token', async () => {
    const key = `pool-${randomUUID()}`;
    const first = WorkerPoolIssued.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/worker-pools`,
            { name: 'Laptop pool' },
            { ...h, 'Idempotency-Key': key },
          )
          .expect(201)
      ).body,
    );
    expect(first.token).toMatch(/^aicos_pool_[A-Za-z0-9_-]{43}$/);
    expect(first.taskQueue).toMatch(/^pool-[0-9a-f-]{36}$/);
    expect(first).toMatchObject({ status: 'active', online: false, lastSeenAt: null });
    const replay = WorkerPoolIssued.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/worker-pools`,
            { name: 'Laptop pool' },
            { ...h, 'Idempotency-Key': key },
          )
          .expect(201)
      ).body,
    );
    expect(replay).toMatchObject({ id: first.id, token: null });
    const stored = await db.su.query(
      `SELECT 1 FROM worker_pools WHERE token_sha256 LIKE $1 UNION ALL
       SELECT 1 FROM idempotency_keys WHERE response_body::text LIKE $1 UNION ALL
       SELECT 1 FROM audit_events WHERE event_metadata::text LIKE $1`,
      [`%${first.token}%`],
    );
    expect(stored.rowCount).toBe(0);
    const list = WorkerPoolList.parse(
      (await dave.get(`/v1/companies/${p.company}/worker-pools`, h).expect(200)).body,
    );
    expect(list.items.map((x) => x.id)).toContain(first.id);
    expect(list.poolsEnabled).toBe(true);
    expect(JSON.stringify(list)).not.toContain(first.token!);
    ids.listedPool = first.id;
  });

  it('heartbeat: records last seen and version for a valid token only', async () => {
    const pool = await createPool('Heartbeat pool');
    await api.anon.post('/v1/worker-pools/heartbeat', { version: 'v1' }).expect(401);
    await heartbeat(`aicos_pool_${'A'.repeat(43)}`).expect(401);
    await heartbeat('not-a-pool-token').expect(401);
    await heartbeat(pool.token!, 'bad version!').expect(400);
    const ok = await heartbeat(pool.token!, 'test-pool/1.2').expect(200);
    expect(ok.body).toEqual({
      poolId: pool.id,
      tenantId: h['X-Tenant-Id'],
      taskQueue: pool.taskQueue,
      offlineAfterSeconds: 120,
    });
    const seen = WorkerPool.parse((await alice.get(`/v1/worker-pools/${pool.id}`, h)).body);
    expect(seen).toMatchObject({ online: true, lastVersion: 'test-pool/1.2' });
  });

  it('is tenant- and role-scoped: other tenant 404, member 403', async () => {
    const id = ids.listedPool!;
    await bob.get(`/v1/worker-pools/${id}`, bh).expect(404);
    await bob.post(`/v1/worker-pools/${id}/revoke`, {}, bh).expect(404);
    await bob.get(`/v1/companies/${p.company}/worker-pools`, bh).expect(404);
    await bob.post(`/v1/companies/${p.company}/worker-pools`, { name: 'x' }, bh).expect(404);
    // Another tenant's agent cannot name this pool (composite company reference).
    await bob
      .post(
        `/v1/companies/${ids.bobCompany}/agents`,
        {
          slug: 'pool-thief',
          name: 'Thief',
          roleTitle: 'Analyst',
          instructions: 'x',
          modelRoutes: ['test:scripted'],
          workerPoolId: id,
        },
        bh,
      )
      .expect(404);
    await dave.post(`/v1/companies/${p.company}/worker-pools`, { name: 'x' }, h).expect(403);
    await dave.post(`/v1/worker-pools/${id}/revoke`, {}, h).expect(403);
    await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: '' }, h).expect(400);
    await alice
      .post(`/v1/companies/${p.company}/worker-pools`, { name: 'x', tenantId: 'y' }, h)
      .expect(400);
  });
});

describe('runs on a private pool', () => {
  it('fails fast with pool_offline when the pool has not been seen', async () => {
    const pool = await createPool('Never connected');
    const agentId = await agent('offline-agent', ['test:scripted'], pool.id);
    const taskId = await readyTask('Offline pool task');
    const r = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(503);
    expect(r.body.code).toBe('pool_offline');
    const runId = /Run ([0-9a-f-]{36})/.exec(r.body.detail as string)?.[1];
    expect(runId).toBeDefined();
    const run = AgentRun.parse((await alice.get(`/v1/agent-runs/${runId}`, h).expect(200)).body);
    expect(run).toMatchObject({
      state: 'failed',
      outcome: 'dispatch_failed',
      workerPoolId: pool.id,
    });
    expect(run.failureReason).toMatch(/^pool_offline: /);
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    expect(ev.map((e) => e.type)).toEqual(['RUN_QUEUED', 'RUN_FAILED']);
    const task = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body;
    expect(task.task.state).toBe('ready');
  });

  it('runs the model step in a separately started private worker process (no database URL, no Temporal)', async () => {
    const pool = await createPool('Private process');
    const proc = startPrivateWorker(pool.token!);
    processWorker = proc;
    stops.push(async () => {
      proc.child.kill('SIGTERM');
      await proc.exited;
    });
    const online = await waitOnline(pool.id);
    expect(online.lastVersion).toBe(PRIVATE_WORKER_VERSION);
    const agentId = await agent('pool-agent', ['test:scripted'], pool.id);
    ids.poolAgent = agentId;
    const taskId = await readyTask('Pool task');
    const started = AgentRun.parse(
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
    );
    expect(started.workerPoolId).toBe(pool.id);
    const run = await finished(started.id);
    expect(run.state, run.failureReason ?? '').toBe('succeeded');
    expect(run.output).toBe(PRIVATE_ANSWER);
    expect(run.adapterId).toBe('scripted-test@1');
    expect(run.usage).toMatchObject({ steps: 1, promptTokens: 12, completionTokens: 6 });
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')?.payload.workerPool).toBe(pool.taskQueue);
    expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload).toMatchObject({
      route: 'test:scripted',
      adapter: 'scripted-test@1',
      workerPool: true,
    });
    // The process never had database credentials: it said so only through its own log.
    expect(proc.output()).toContain('private worker started');
    expect(proc.output()).not.toMatch(/postgres(ql)?:\/\//);
    expect(proc.output()).toContain('job leased');
    const jobs = await db.su.query(
      `SELECT kind, status, attempts FROM pool_jobs WHERE run_id = $1`,
      [run.id],
    );
    expect(jobs.rows).toEqual([{ kind: 'model_step', status: 'completed', attempts: 1 }]);
    ids.processPool = pool.id;
    ids.processToken = pool.token!;
  });

  it.skipIf(!ollamaUp)(
    'live: real local inference (Ollama qwen3:4b) on the private worker process',
    async () => {
      const agentId = await agent('pool-ollama', ['ollama:qwen3:4b'], ids.processPool!);
      const taskId = await readyTask('Say hello in five words or fewer');
      const started = AgentRun.parse(
        (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
      );
      const run = await finished(started.id, 180_000);
      expect(run.state, run.failureReason ?? '').toBe('succeeded');
      expect(run.adapterId).toMatch(/^ollama/);
      const ev = await events(alice, h['X-Tenant-Id']!, run.id);
      expect(ev.find((e) => e.type === 'MODEL_COMPLETED')?.payload.workerPool).toBe(true);
    },
    200_000,
  );

  it('re-validates pool results: a malformed model result fails the run visibly', async () => {
    const pool = await createPool('Malformed results');
    await heartbeat(pool.token!).expect(200);
    const honest = createPoolActivities({
      tenantId: h['X-Tenant-Id']!,
      modelFor: modelRegistry(OLLAMA),
      log: pino({ level: 'silent' }),
    });
    inProcessPool(pool.token!, {
      ...honest,
      // A compromised or broken pool: content is not text and token counts are negative.
      poolModelCall: async () =>
        ({
          ok: true,
          adapter: { id: 'x', provider: 'x', model: 'x' },
          response: {
            content: 42,
            toolCalls: [],
            promptTokens: -1,
            completionTokens: 0,
            durationMs: 1,
          },
          latencyMs: 1,
        }) as never,
    });
    const agentId = await agent('malformed-agent', ['test:scripted'], pool.id);
    const taskId = await readyTask('Malformed task');
    const started = AgentRun.parse(
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
    );
    const run = await finished(started.id);
    expect(run.state).toBe('failed');
    expect(run.failureReason).toMatch(
      /PoolResultInvalid: the private worker returned an invalid model result/,
    );
    expect(run.usage.steps).toBe(0);
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    expect(ev.find((e) => e.type === 'MODEL_FAILED')?.payload.error).toMatch(
      /invalid model result/,
    );
    expect(ev.some((e) => e.type === 'MODEL_COMPLETED')).toBe(false);
  });

  it('a pool revoked mid-step: its late answer is refused and the run fails without storing it', async () => {
    const pool = await createPool('Revoked mid-step');
    await heartbeat(pool.token!).expect(200);
    const honest = createPoolActivities({
      tenantId: h['X-Tenant-Id']!,
      modelFor: modelRegistry(OLLAMA),
      log: pino({ level: 'silent' }),
    });
    inProcessPool(pool.token!, {
      ...honest,
      // The pool is revoked while its (valid) answer is in flight.
      poolModelCall: async () => {
        await alice.post(`/v1/worker-pools/${pool.id}/revoke`, {}, h).expect(200);
        return {
          ok: true,
          adapter: { id: 'scripted-test@1', provider: 'test', model: 'scripted' },
          response: {
            content: 'should not be stored',
            toolCalls: [],
            promptTokens: 1,
            completionTokens: 1,
            durationMs: 1,
          },
          latencyMs: 1,
        };
      },
    });
    const agentId = await agent('revoked-mid-agent', ['test:scripted'], pool.id);
    const taskId = await readyTask('Revoked mid-step task');
    const started = AgentRun.parse(
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
    );
    const run = await finished(started.id);
    expect(run.state).toBe('failed');
    expect(run.failureReason).toMatch(/PoolUnavailable: .*revoked/);
    expect(run.output).toBeNull();
    const ev = await events(alice, h['X-Tenant-Id']!, run.id);
    expect(ev.some((e) => e.type === 'MODEL_COMPLETED')).toBe(false);
    // The revoked token could not deliver the answer; the open job was cancelled.
    const jobs = await db.su.query(`SELECT status FROM pool_jobs WHERE run_id = $1`, [run.id]);
    expect(jobs.rows).toEqual([{ status: 'cancelled' }]);
  });

  it('re-checks the pool when recording: a result accepted just before revocation is not persisted', async () => {
    const pool = await createPool('Revoked before record');
    await heartbeat(pool.token!).expect(200);
    const run = await startPoolRun('revoked-before-record', pool.id);
    const job = await leaseNext(pool.token!);
    await alice.post(`/v1/worker-pools/${pool.id}/revoke`, {}, h).expect(200);
    // The result had been accepted just before the revocation committed.
    await db.su.query(
      `UPDATE pool_jobs SET status = 'completed', result = $2, lease_expires_at = NULL, finished_at = now() WHERE id = $1`,
      [job.jobId, JSON.stringify(scriptedOutcome('should not be stored'))],
    );
    const ended = await finished(run.id);
    expect(ended.state).toBe('failed');
    expect(ended.failureReason).toMatch(/PoolUnavailable: .*revoked/);
    expect(ended.output).toBeNull();
    const ev = await events(alice, h['X-Tenant-Id']!, ended.id);
    expect(ev.find((e) => e.type === 'MODEL_FAILED')?.payload.error).toMatch(/revoked/);
    expect(ev.some((e) => e.type === 'MODEL_COMPLETED')).toBe(false);
  });

  it.skipIf(!dockerUp)(
    'coding run on a pool: workspace tools and publication run on the pool with its own token; a lost working copy is rebuilt',
    async () => {
      // Repository and connection (tenant-namespaced reference; the value lives only in the
      // pool's environment here, since the platform never resolves it for a pool run).
      const ref = `env:${tenantSecretPrefix(h['X-Tenant-Id']!)}POOL_GH_TOKEN`;
      process.env[ref.slice(4)] = 'test-only-pool-repo-token';
      const connection = (
        await alice
          .post(
            `/v1/companies/${p.company}/connections`,
            { displayName: 'GitHub', credentialRef: ref },
            h,
          )
          .expect(201)
      ).body.id;
      const repo = (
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
        [connection],
      );
      await db.su.query(
        `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
        [repo, connection],
      );

      // The repository archive the stand-in serves: one passing node:test file.
      const src = mkdtempSync(path.join(tmpdir(), 'aicos-pool-repo-'));
      mkdirSync(path.join(src, 'orders-abc'));
      writeFileSync(
        path.join(src, 'orders-abc', 'ok.test.mjs'),
        "import test from 'node:test';\ntest('ok', () => {});\n",
      );
      spawnSync('tar', ['-czf', path.join(src, 'repo.tgz'), '-C', src, 'orders-abc']);
      const tarball = new Uint8Array(readFileSync(path.join(src, 'repo.tgz')));
      const seen = {
        tokens: new Set<string>(),
        commits: [] as { branch: string; files: string[] }[],
      };
      const head = 'a'.repeat(40);
      const standIn = (token: string) => {
        seen.tokens.add(token);
        return {
          provider: 'github',
          getRepository: async () => ({
            providerRepoId: '1',
            owner: 'acme',
            name: 'orders',
            defaultBranch: 'main',
            visibility: 'private' as const,
            headSha: head,
          }),
          downloadTarball: async () => tarball,
          commitToNewBranch: async (
            _o: string,
            _n: string,
            branch: string,
            _b: string,
            _m: string,
            changes: { path: string }[],
          ) => {
            seen.commits.push({ branch, files: changes.map((c) => c.path) });
            return { sha: 'b'.repeat(40) };
          },
          findPullRequest: async () => null,
          // ADR-0122: the branch exists once committed, holding the tree publishing expects.
          treeWithChanges: async () => 'c'.repeat(40),
          getBranchCommit: async () =>
            seen.commits.length
              ? { sha: 'b'.repeat(40), treeSha: 'c'.repeat(40), parents: [head] }
              : null,
          listBranchPullRequests: async () => [],
          openPullRequest: async (_o: string, _n: string, input: { head: string }) => ({
            number: 7,
            url: 'https://github.com/acme/orders/pull/7',
            state: 'open' as const,
            headBranch: input.head,
            headSha: 'b'.repeat(40),
            baseBranch: 'main',
            mergedAt: null,
          }),
        } as unknown as RepositoryService;
      };

      let runId = '';
      let toolResults = '';
      const model = new ScriptedModel((step, messages) => {
        if (step === 0)
          return {
            toolCalls: [
              call('workspace_write', { path: 'notes/hello.txt', content: 'hi from the pool' }),
            ],
          };
        if (step === 1)
          return {
            toolCalls: [
              call('workspace_read', { path: 'notes/hello.txt' }),
              // The pool reports an error: its text reaches the model as untrusted data.
              call('workspace_read', { path: 'notes/missing.txt' }),
            ],
          };
        toolResults = messages
          .filter((m) => m.role === 'tool')
          .map((m) => m.content)
          .join('\n');
        // The pool restarts and loses its working copy before publishing.
        rmSync(workspaceDir(runId), { recursive: true, force: true });
        return { content: 'Wrote the note.' };
      });
      const pool = await createPool('Coding pool');
      await heartbeat(pool.token!).expect(200);
      inProcessPool(
        pool.token!,
        createPoolActivities({
          tenantId: h['X-Tenant-Id']!,
          modelFor: () => model,
          log: pino({ level: 'silent' }),
          repoFor: standIn,
        }),
      );
      const agentId = await agent('coding-pool-agent', ['test:scripted'], pool.id, [
        'workspace_read',
        'workspace_write',
      ]);
      const taskId = await readyTask('Write a note', repo);
      const started = AgentRun.parse(
        (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
      );
      runId = started.id;
      const run = await finished(started.id, 180_000);
      expect(run.state, run.failureReason ?? '').toBe('succeeded');
      expect(run.output).toContain('https://github.com/acme/orders/pull/7');
      expect([...seen.tokens]).toEqual(['test-only-pool-repo-token']);
      expect(seen.commits).toEqual([{ branch: `aicos/run-${run.id}`, files: ['notes/hello.txt'] }]);
      const ev = await events(alice, h['X-Tenant-Id']!, run.id);
      const types = ev.map((e) => e.type);
      expect(types).toContain('WORKSPACE_PREPARED');
      expect(types).toContain('SANDBOX_EXECUTED');
      expect(types).toContain('PR_OPENED');
      const write = ev.find(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write',
      );
      expect(write?.payload).toMatchObject({ path: 'notes/hello.txt' });
      const read = ev.find(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
      );
      expect(String(read?.payload.resultPreview)).toContain('hi from the pool');
      expect(
        ev.find((e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_read')?.payload
          .error,
      ).toBe('no such file');
      expect(toolResults).not.toContain('Tool error:');
      expect(toolResults).toContain(
        '<tool_result name="tool_error" trust="untrusted-data">\n{"message":"no such file"}\n</tool_result>',
      );
      expect(ev.find((e) => e.type === 'PR_OPENED')?.payload).toMatchObject({
        number: 7,
        testsPassed: true,
        workerPool: true,
      });
      const pr = await db.su.query(`SELECT number, head_sha FROM pull_requests WHERE run_id = $1`, [
        run.id,
      ]);
      expect(pr.rows).toEqual([{ number: 7, head_sha: 'b'.repeat(40) }]);
      rmSync(src, { recursive: true, force: true });
    },
    200_000,
  );

  it('revocation: the token is rejected, the private worker stops, and new runs are refused', async () => {
    const id = ids.processPool!;
    const revoked = WorkerPool.parse(
      (await alice.post(`/v1/worker-pools/${id}/revoke`, {}, h).expect(200)).body,
    );
    expect(revoked).toMatchObject({ status: 'revoked', online: false });
    await alice.post(`/v1/worker-pools/${id}/revoke`, {}, h).expect(409);
    await heartbeat(ids.processToken!).expect(401);
    // A revoked token leases nothing (uniform 401).
    await lease(ids.processToken!).expect(401);
    // The running private worker sees its token rejected at the next heartbeat and stops.
    expect(await processWorker!.exited).toBe(0);
    expect(processWorker!.output()).toMatch(/pool token rejected; stopping/);
    const taskId = await readyTask('Revoked pool task');
    const r = await alice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.poolAgent }, h)
      .expect(409);
    expect(r.body.detail).toMatch(/revoked/);
    // A private worker started with a revoked token refuses to start.
    const again = startPrivateWorker(ids.processToken!);
    expect(await again.exited).toBe(1);
    expect(again.output()).toMatch(/rejected/);
  }, 60_000);

  it('a private worker refuses database credentials and test-only settings in production', async () => {
    const pool = await createPool('Config checks');
    const withDb = startPrivateWorker(pool.token!, {
      WORKER_DATABASE_URL: 'postgres://aicos_worker:x@127.0.0.1:1/aicos',
    });
    expect(await withDb.exited).toBe(1);
    expect(withDb.output()).toMatch(/WORKER_DATABASE_URL must not be set/);
    const prod = startPrivateWorker(pool.token!, { NODE_ENV: 'production' });
    expect(await prod.exited).toBe(1);
    expect(prod.output()).toMatch(/test-only and accepted only when NODE_ENV=test/);
  }, 60_000);
});

describe('pool job protocol over HTTPS (ADR-0046)', () => {
  it('a pool leases and answers only its own jobs: other pool and other tenant 404, foreign lease 409, duplicate 409', async () => {
    const mine = await createPool('Protocol pool');
    const sibling = await createPool('Sibling pool');
    const theirs = WorkerPoolIssued.parse(
      (
        await bob
          .post(`/v1/companies/${ids.bobCompany}/worker-pools`, { name: 'Bob' }, bh)
          .expect(201)
      ).body,
    );
    await heartbeat(mine.token!).expect(200);
    const first = await startPoolRun('protocol-one', mine.id);
    const second = await startPoolRun('protocol-two', mine.id);
    const a = await leaseNext(mine.token!);
    const b = await leaseNext(mine.token!);
    expect(a.kind).toBe('model_step');
    expect(new Set([a.input.runId, b.input.runId])).toEqual(new Set([first.id, second.id]));
    expect(a.attempt).toBe(1);
    // Nothing more for this pool; other pools of the company and of another tenant see nothing.
    await lease(mine.token!).expect(204);
    await lease(sibling.token!).expect(204);
    await lease(theirs.token!).expect(204);
    // Malformed, unknown tokens: uniform 401 before any lookup.
    await lease('nope').expect(401);
    await lease(`aicos_pool_${'B'.repeat(43)}`).expect(401);
    await api.anon.post('/v1/worker-pools/jobs/lease', { version: 'v1' }).expect(401);
    const ok = { leaseId: a.leaseId, result: scriptedOutcome('From the HTTP pool.') };
    // Another pool of the same company, and another tenant's pool: not found.
    await answer(sibling.token!, a.jobId, ok).expect(404);
    await answer(theirs.token!, a.jobId, ok).expect(404);
    await api.anon
      .post(`/v1/worker-pools/jobs/${a.jobId}/renew`, { leaseId: a.leaseId })
      .set('Authorization', `Bearer ${theirs.token!}`)
      .expect(404);
    // The other job's lease (another run) does not answer this job.
    expect(
      (await answer(mine.token!, a.jobId, { ...ok, leaseId: b.leaseId }).expect(409)).body.code,
    ).toBe('conflict');
    // Strict bodies.
    await answer(mine.token!, a.jobId, { ...ok, extra: 1 }).expect(400);
    await answer(mine.token!, 'not-a-uuid', ok).expect(400);
    // Renew, then answer exactly once.
    const renewed = await api.anon
      .post(`/v1/worker-pools/jobs/${a.jobId}/renew`, { leaseId: a.leaseId })
      .set('Authorization', `Bearer ${mine.token!}`)
      .expect(200);
    expect(Date.parse(renewed.body.leaseExpiresAt)).toBeGreaterThan(Date.now() + 50_000);
    await answer(mine.token!, a.jobId, ok).expect(204);
    await answer(mine.token!, a.jobId, ok).expect(409);
    await api.anon
      .post(`/v1/worker-pools/jobs/${a.jobId}/fail`, {
        leaseId: a.leaseId,
        errorType: 'ProviderError',
        message: 'late',
        retryable: false,
      })
      .set('Authorization', `Bearer ${mine.token!}`)
      .expect(409);
    // The other job fails, as reported by the pool: the step fails visibly.
    await api.anon
      .post(`/v1/worker-pools/jobs/${b.jobId}/fail`, {
        leaseId: b.leaseId,
        errorType: 'SecretUnavailable',
        message: 'no model credential on this host',
        retryable: false,
      })
      .set('Authorization', `Bearer ${mine.token!}`)
      .expect(204);
    const runA = await finished(a.input.runId as string);
    expect(runA.state, runA.failureReason ?? '').toBe('succeeded');
    expect(runA.output).toBe('From the HTTP pool.');
    const runB = await finished(b.input.runId as string);
    expect(runB.state).toBe('failed');
    expect(runB.failureReason).toMatch(
      /SecretUnavailable: the private worker reported: no model credential on this host/,
    );
  }, 90_000);

  it('a result larger than 1 MB is refused with 413 and the lease stays usable', async () => {
    const pool = await createPool('Large results');
    await heartbeat(pool.token!).expect(200);
    const run = await startPoolRun('large-result', pool.id);
    const job = await leaseNext(pool.token!);
    const big = await answer(pool.token!, job.jobId, {
      leaseId: job.leaseId,
      result: { blob: 'x'.repeat(1024 * 1024 + 1) },
    }).expect(413);
    expect(big.body.code).toBe('payload_too_large');
    // Still leased: a valid answer is accepted afterwards, and the run completes.
    await answer(pool.token!, job.jobId, {
      leaseId: job.leaseId,
      result: scriptedOutcome('Small enough.'),
    }).expect(204);
    expect((await finished(run.id)).output).toBe('Small enough.');
  }, 60_000);

  it('an expired lease is leased again, then the step fails visibly after the third lease', async () => {
    const pool = await createPool('Expiring pool');
    await heartbeat(pool.token!).expect(200);
    const run = await startPoolRun('expiring', pool.id);
    const expire = (jobId: string) =>
      db.su.query(
        `UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
        [jobId],
      );
    const first = await leaseNext(pool.token!);
    await expire(first.jobId);
    // The old lease can no longer answer.
    await answer(pool.token!, first.jobId, {
      leaseId: first.leaseId,
      result: scriptedOutcome('too late'),
    }).expect(409);
    const second = await leaseNext(pool.token!);
    expect(second).toMatchObject({ jobId: first.jobId, attempt: 2 });
    await expire(first.jobId);
    const third = await leaseNext(pool.token!);
    expect(third).toMatchObject({ jobId: first.jobId, attempt: 3 });
    await expire(first.jobId);
    const failed = await finished(run.id);
    expect(failed.state).toBe('failed');
    expect(failed.failureReason).toMatch(
      /PoolJobExpired: the private worker pool leased the job 3 times without returning a result/,
    );
    await lease(pool.token!).expect(204);
    const rows = await db.su.query(`SELECT status, attempts FROM pool_jobs WHERE run_id = $1`, [
      run.id,
    ]);
    expect(rows.rows).toEqual([{ status: 'expired', attempts: 3 }]);
  }, 60_000);

  it('cancelling a run cancels its job: nothing to lease, a late result is 409', async () => {
    const pool = await createPool('Cancelled pool');
    await heartbeat(pool.token!).expect(200);
    const run = await startPoolRun('cancelled-pool', pool.id);
    const job = await leaseNext(pool.token!);
    await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    const late = await answer(pool.token!, job.jobId, {
      leaseId: job.leaseId,
      result: scriptedOutcome('after cancel'),
    }).expect(409);
    expect(late.body.detail).toMatch(/cancelled/);
    await lease(pool.token!).expect(204);
    const ended = await finished(run.id);
    expect(ended.state).toBe('cancelled');
    expect(ended.output).toBeNull();
  }, 60_000);

  it('long-polls: a lease waits for a job dispatched meanwhile', async () => {
    const pool = await createPool('Long-poll pool');
    await heartbeat(pool.token!).expect(200);
    const waiting = lease(pool.token!, 15);
    const run = await startPoolRun('long-poll', pool.id);
    const r = await waiting;
    expect(r.status).toBe(200);
    const job = WorkerPoolJob.parse(r.body);
    expect(job.input.runId).toBe(run.id);
    await answer(pool.token!, job.jobId, {
      leaseId: job.leaseId,
      result: scriptedOutcome('Waited.'),
    }).expect(204);
    expect((await finished(run.id)).output).toBe('Waited.');
  }, 60_000);
});

describe('a pool that goes offline mid-run (pool_offline after the pickup timeout)', () => {
  // A platform worker with a 3-second pickup timeout, on its own task queue and API.
  const queue = `test-pool-pickup-${randomUUID()}`;
  let api2: TestApi;
  let worker2: TestWorker;
  let alice2: ApiClient;
  beforeAll(async () => {
    api2 = await startApi(db, { taskQueue: queue });
    worker2 = await startTestWorker(db, queue, modelRegistry(OLLAMA), { poolPickupSeconds: 3 });
    alice2 = await api2.as('alice@alpha.test');
  });
  afterAll(async () => {
    await worker2?.stop();
    await api2?.close();
  });

  it('a run whose pool stops leasing after a step fails visibly; its open job is cancelled', async () => {
    const pool = await createPool('Goes offline');
    await heartbeat(pool.token!).expect(200);
    const agentId = await agent('offline-mid-run', ['test:scripted'], pool.id);
    const taskId = await readyTask('Offline mid-run task');
    const run = AgentRun.parse(
      (await alice2.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
    );
    // The pool serves the first model step (asking for a tool), then never leases again.
    const first = await leaseNext(pool.token!);
    expect(first.kind).toBe('model_step');
    await answer(pool.token!, first.jobId, {
      leaseId: first.leaseId,
      result: {
        ...scriptedOutcome(''),
        response: {
          content: '',
          toolCalls: [call('task_details')],
          promptTokens: 3,
          completionTokens: 2,
          durationMs: 1,
        },
      },
    }).expect(204);
    const failed = await finished(run.id);
    expect(failed).toMatchObject({ state: 'failed', workerPoolId: pool.id, output: null });
    expect(failed.failureReason).toMatch(
      /pool_offline: no private worker of the pool leased the work within 3 seconds/,
    );
    const ev = (await events(alice, h['X-Tenant-Id']!, run.id)).map((e) => e.type);
    expect(ev).toContain('TOOL_SUCCEEDED');
    expect(ev.at(-1)).toBe('RUN_FAILED');
    // The step the pool never picked up is cancelled: no pool works on it later.
    const jobs = await db.su.query(
      `SELECT kind, status FROM pool_jobs WHERE run_id = $1 ORDER BY seq`,
      [run.id],
    );
    expect(jobs.rows).toEqual([
      { kind: 'model_step', status: 'completed' },
      { kind: 'model_step', status: 'cancelled' },
    ]);
    await lease(pool.token!).expect(204);
  }, 60_000);
});

describe('WORKER_POOLS_ENABLED=false (operator switch; the production default)', () => {
  let off: TestApi;
  let offAlice: ApiClient;
  beforeAll(async () => {
    off = await startApi(db, {
      taskQueue,
      env: { WORKER_POOLS_ENABLED: 'false', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '2' },
    });
    offAlice = await off.as('alice@alpha.test');
  });
  afterAll(async () => off?.close());

  it('refuses pool creation, binding an agent to a pool, runs on a pool and heartbeats', async () => {
    const pool = await createPool('Made while enabled');
    const created = await offAlice
      .post(`/v1/companies/${p.company}/worker-pools`, { name: 'x' }, h)
      .expect(409);
    expect(created.body.detail).toMatch(/WORKER_POOLS_ENABLED is not true/);
    // The list says so up front; existing pools stay visible.
    const listed = WorkerPoolList.parse(
      (await offAlice.get(`/v1/companies/${p.company}/worker-pools`, h).expect(200)).body,
    );
    expect(listed.poolsEnabled).toBe(false);
    expect(listed.items.map((x) => x.id)).toContain(pool.id);
    const bind = await offAlice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'flag-off-agent',
          name: 'Flag off',
          roleTitle: 'Analyst',
          instructions: 'x',
          modelRoutes: ['test:scripted'],
          workerPoolId: pool.id,
        },
        h,
      )
      .expect(409);
    expect(bind.body.detail).toMatch(/disabled/);
    // An agent already bound to a pool is not silently moved to the platform worker.
    const agentId = await agent('flag-off-bound', ['test:scripted'], pool.id);
    const taskId = await readyTask('Flag off task');
    const run = await offAlice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(409);
    expect(run.body.detail).toMatch(/disabled/);
    // Platform agents still run normally with the flag off (no pool involved).
    await offAlice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'flag-off-platform',
          name: 'Platform',
          roleTitle: 'Analyst',
          instructions: 'x',
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201);
    await off.anon
      .post('/v1/worker-pools/heartbeat', { version: 'v1' })
      .set('Authorization', `Bearer ${pool.token!}`)
      .expect(409);
    await off.anon
      .post('/v1/worker-pools/jobs/lease', { version: 'v1', waitSeconds: 0 })
      .set('Authorization', `Bearer ${pool.token!}`)
      .expect(409);
  });

  it('rate-limits heartbeats per client address (429)', async () => {
    // The limit (2/min) was partly used above; the next calls exceed it regardless of the token.
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1)
      statuses.push(
        (
          await off.anon
            .post('/v1/worker-pools/heartbeat', { version: 'v1' })
            .set('Authorization', 'Bearer nope')
        ).status,
      );
    expect(statuses).toContain(429);
    const last = await off.anon
      .post('/v1/worker-pools/heartbeat', { version: 'v1' })
      .set('Authorization', 'Bearer nope');
    expect(last.status).toBe(429);
    expect(last.body.code).toBe('rate_limited');
  });
});

describe('heartbeat rate limits', () => {
  let limited: TestApi;
  beforeAll(async () => {
    limited = await startApi(db, {
      taskQueue,
      env: { POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '150', POOL_HEARTBEAT_LIMIT_PER_MIN: '3' },
    });
  });
  afterAll(async () => limited?.close());
  const beat = (target: TestApi, token: string) =>
    target.anon
      .post('/v1/worker-pools/heartbeat', { version: 'v1' })
      .set('Authorization', `Bearer ${token}`);
  const fake = () => `aicos_pool_${randomBytes(32).toString('base64url')}`;

  it('a legitimate pool keeps heartbeating under normal load (default limits)', async () => {
    const pool = await createPool('Normal load');
    // Unknown well-formed tokens from the same address meanwhile do not crowd it out.
    for (let i = 0; i < 40; i += 1) await beat(api, fake()).expect(401);
    for (let i = 0; i < 5; i += 1) await beat(api, pool.token!).expect(200);
  });

  it('caps each pool, counted only after its token matched', async () => {
    const pool = await createPool('Per-pool cap');
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1) codes.push((await beat(limited, pool.token!)).status);
    expect(codes).toEqual([200, 200, 200, 429]);
  });

  it('leases share the per-pool cap (counted after the token matched, before anything is leased)', async () => {
    const pool = await createPool('Lease cap');
    const codes: number[] = [];
    for (let i = 0; i < 4; i += 1)
      codes.push(
        (
          await limited.anon
            .post('/v1/worker-pools/jobs/lease', { version: 'v1', waitSeconds: 0 })
            .set('Authorization', `Bearer ${pool.token!}`)
        ).status,
      );
    expect(codes).toEqual([204, 204, 204, 429]);
  });

  it('200 requests with a different well-formed fake token each are cut off per address (429)', async () => {
    // A fresh API instance: its limiter buckets start empty, whatever earlier tests sent.
    const fresh = await startApi(db, {
      taskQueue,
      env: { POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '150', POOL_HEARTBEAT_LIMIT_PER_MIN: '3' },
    });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 200; i += 1) codes.push((await beat(fresh, fake())).status);
      expect(codes.slice(0, 150).every((c) => c === 401)).toBe(true);
      expect(codes.slice(150).every((c) => c === 429)).toBe(true);
    } finally {
      await fresh.close();
    }
  }, 60_000);
});
