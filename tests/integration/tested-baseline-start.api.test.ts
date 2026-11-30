import { githubRepositoryTransport } from '../support/github-transport.js';
import { startNative, stopNative } from '../support/native-api.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  BaselineCheck,
  ExecutionPolicy,
  InvitationCreated,
  RepositoryTestProfile,
  TaskEvidence,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { ProviderError, tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';

/**
 * ADR-0128: "Start from this tested baseline". A run started from a passing baseline check is
 * pinned (check id and tested commit) at authorization and prepares exactly that commit on both
 * execution paths (the platform worker and an in-process private pool over the HTTPS job
 * protocol), even when the branch advances after authorization. Every fact of the check is
 * resolved and re-checked by the API: a moved or unreadable head, a failed check, a changed
 * profile, another pool and another tenant's check start nothing. Real PostgreSQL, Keycloak
 * tokens, Temporal and the REAL Docker sandbox on REAL git fixtures behind a GitHub stand-in.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let transport: Awaited<ReturnType<typeof githubRepositoryTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `tested-baseline-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'nothing' });
const modelCalls = { n: 0 };
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    return script(messages.filter((m) => m.role === 'assistant').length);
  });

type Hook = (args: unknown[], real: (...a: unknown[]) => Promise<unknown>) => Promise<unknown>;
let hooks: Record<string, Hook> = {};
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            const real = async (...a: unknown[]) => svc[prop as string]!(owner, name, ...a);
            const hook = hooks[prop as string];
            return hook ? hook(rest, real) : real(...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const PASSING = {
  'src/add.mjs': 'export const add = (a, b) => a + b;\n',
  'test/add.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/add.mjs';",
    "test('adds', () => assert.equal(add(2, 3), 5));",
    '',
  ].join('\n'),
};
const FAILING = { ...PASSING, 'src/add.mjs': 'export const add = (a, b) => a - b;\n' };

async function repository(name: string, files: Record<string, string>) {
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
  const s = repoStandIn('acme', name, files);
  standIns.set(`acme/${name}`, s);
  return { id, s };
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
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function codingTask(repositoryId: string, title: string) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      { title, description: 'Change it.', acceptanceCriteria: ['Tests pass'], repositoryId },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

/** A real baseline check of the selection, to its end. */
async function check(taskId: string, agentId: string, profileVersion = 0) {
  const queued = BaselineCheck.parse(
    (
      await alice
        .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId }, ifm(profileVersion))
        .expect(202)
    ).body,
  );
  const until = Date.now() + 150_000;
  for (;;) {
    const c = BaselineCheck.parse(
      (await alice.get(`/v1/baseline-checks/${queued.id}`, h).expect(200)).body,
    );
    if (c.status === 'completed' || c.status === 'failed') return c;
    if (Date.now() > until) throw new Error(`check ${c.id} still ${c.status}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** What a refused start must never leave behind, for the task and the tenant. */
async function nothingStarted(taskId: string) {
  const [r] = await q<{ runs: number; reservations: number; dispatches: number; state: string }>(
    `SELECT (SELECT count(*)::int FROM agent_runs WHERE task_id = $1) AS runs,
            (SELECT count(*)::int FROM model_spend_reservations r
               JOIN agent_runs a ON a.id = r.run_id WHERE a.task_id = $1) AS reservations,
            (SELECT count(*)::int FROM run_dispatches WHERE task_id = $1) AS dispatches,
            (SELECT state FROM tasks WHERE id = $1) AS state`,
    [taskId],
  );
  expect(r).toEqual({ runs: 0, reservations: 0, dispatches: 0, state: 'ready' });
}

const start = (taskId: string, agentId: string, baselineCheckId: string, c = rustAlice, hh = h) =>
  c.post(`/v1/tasks/${taskId}/runs`, { agentId, baselineCheckId }, hh);

const finished = (runId: string) =>
  waitForRun(alice, tenant, runId, (r) => r.state !== 'queued' && r.state !== 'running', 180_000);
const prepared = async (runId: string) =>
  (
    await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'WORKSPACE_PREPARED'`,
      [runId],
    )
  )[0]?.payload;

beforeAll(async () => {
  db = await createTestDatabase();
  // The API reads the provider head through the same GitHub stand-in.
  api = await startApi(db, { taskQueue, github: repoFor as never });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'tested-baseline');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}TESTED_BASELINE_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  transport = await githubRepositoryTransport(repoFor);
  native = await startNative(db.runtimeUrl, {
    ...transport.env,
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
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
  ids.hosted = await agent('baseline-hosted');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  const poolClient = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: pool.token!,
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
  const running = poolClient.run();
  stops.push(async () => {
    poolClient.stop();
    await running;
  });
  ids.pooled = await agent('baseline-pooled', pool.id);
  // Another organization, with a task and an employee of its own.
  const other = await createTenant(bob, 'tested-baseline-other');
  bh = { 'X-Tenant-Id': other };
  const op = await seedPortfolio(bob, other);
  ids.otherAgent = (
    await bob
      .post(
        `/v1/companies/${op.company}/agents`,
        {
          slug: 'other',
          name: 'other',
          roleTitle: 'Engineer',
          instructions: 'x',
          allowedTools: [],
          modelRoutes: ['test:scripted'],
        },
        bh,
      )
      .expect(201)
  ).body.id as string;
  const ot = await bob
    .post(`/v1/projects/${op.commerceProject}/tasks`, { title: 'Theirs', description: 'x' }, bh)
    .expect(201);
  await bob
    .post(
      `/v1/tasks/${ot.body.id}/transitions`,
      { to: 'ready', reason: 'go' },
      {
        ...bh,
        'If-Match': '"1"',
      },
    )
    .expect(200);
  ids.otherTask = ot.body.id as string;
}, 240_000);

afterAll(async () => {
  hooks = {};
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe.skipIf(!dockerUp)('a start from a tested baseline is re-checked (ADR-0128)', () => {
  it('refuses a moved or unreadable head, a changed profile, another pool, a failed check and another tenant’s check, starting nothing', async () => {
    const { id, s } = await repository('baseline-refusals', PASSING);
    const taskId = await codingTask(id, 'Refusals');
    const passed = await check(taskId, ids.hosted!);
    expect(passed.report).toMatchObject({ outcome: 'passed', passed: true });
    const before = modelCalls.n;

    // Auditors cannot start runs; another organization sees neither the task nor the check.
    await start(taskId, ids.hosted!, passed.id, carol).expect(403);
    await start(ids.otherTask!, ids.otherAgent!, passed.id, bob, bh).expect(404);
    expect(await q('SELECT 1 FROM agent_runs WHERE task_id = $1', [ids.otherTask])).toHaveLength(0);
    // An unknown check id is not found either; the body is strict.
    await start(taskId, ids.hosted!, randomUUID()).expect(404);
    await rustAlice
      .post(
        `/v1/tasks/${taskId}/runs`,
        { agentId: ids.hosted, baselineCheckId: passed.id, baselineSha: passed.commitSha },
        h,
      )
      .expect(400);

    // Another execution environment than the check's.
    const pool = await start(taskId, ids.pooled!, passed.id).expect(409);
    expect(pool.body.code).toBe('baseline_start_stale');
    expect(pool.body.detail).toMatch(
      /ran on the platform worker, and .* runs on a private worker pool/,
    );

    // The provider head cannot be read: unconfirmed, so refused.
    hooks.getRepository = async () => {
      throw new ProviderError('GitHub unreachable (TypeError)', 0, true);
    };
    const unread = await start(taskId, ids.hosted!, passed.id).expect(409);
    hooks = {};
    expect(unread.body.code).toBe('baseline_start_unavailable');
    expect(unread.body.detail).toMatch(/did not report the head/);

    // The branch moved before authorization.
    const moved = s.root.commit('acme', 'baseline-refusals', { 'NOTES.md': 'moved\n' });
    const stale = await start(taskId, ids.hosted!, passed.id).expect(409);
    expect(stale.body.code).toBe('baseline_start_stale');
    expect(stale.body.detail).toContain(
      `main moved from the tested ${passed.commitSha.slice(0, 12)} to ${moved.slice(0, 12)}`,
    );

    // A fresh check of the moved head, then the profile changes.
    const again = await check(taskId, ids.hosted!);
    expect(again.commitSha).toBe(moved);
    const cur = RepositoryTestProfile.parse(
      (await alice.get(`/v1/repositories/${id}/test-profile`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/repositories/${id}/test-profile`,
        { runner: 'node_test', timeoutSeconds: 90 },
        ifm(cur.version),
      )
      .expect(200);
    const profile = await start(taskId, ids.hosted!, again.id).expect(409);
    expect(profile.body.code).toBe('baseline_start_stale');
    expect(profile.body.detail).toMatch(/test profile changed/);

    // A check that ran and failed is no tested baseline.
    const broken = await repository('baseline-broken', FAILING);
    const brokenTask = await codingTask(broken.id, 'Broken');
    const failed = await check(brokenTask, ids.hosted!);
    expect(failed.report).toMatchObject({ outcome: 'failed', passed: false });
    const notPassing = await start(brokenTask, ids.hosted!, failed.id).expect(409);
    expect(notPassing.body.code).toBe('baseline_start_unavailable');
    expect(notPassing.body.detail).toMatch(/did not pass/);
    // A check of another repository than the task's.
    const other = await start(brokenTask, ids.hosted!, again.id).expect(409);
    expect(other.body.code).toBe('baseline_start_stale');
    expect(other.body.detail).toMatch(/another repository/);

    await nothingStarted(taskId);
    await nothingStarted(brokenTask);
    expect(modelCalls.n).toBe(before);
    // The ordinary start stays available on the failing baseline.
    script = () => ({ content: 'Nothing to change.' });
    const plain = AgentRun.parse(
      (await rustAlice.post(`/v1/tasks/${brokenTask}/runs`, { agentId: ids.hosted }, h).expect(202))
        .body,
    );
    expect(plain).toMatchObject({ baselineCheckId: null, baselineSha: null });
    await finished(plain.id);
  }, 600_000);

  for (const path of ['hosted', 'pooled'] as const)
    it(`${path}: prepares the checked commit after the branch advances, and the baseline pass is no evidence about the change`, async () => {
      const name = `baseline-pinned-${path}`;
      const { id, s } = await repository(name, PASSING);
      const taskId = await codingTask(id, `Pinned ${path}`);
      const agentId = ids[path]!;
      const passed = await check(taskId, agentId);
      expect(passed.report).toMatchObject({ outcome: 'passed', passed: true });
      const tested = git(s.dir, 'rev-parse', 'main');
      expect(passed.commitSha).toBe(tested);
      // The agent's change breaks the suite the baseline passed.
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: 'export const add = (a, b) => a * b;\n',
                  // ADR-0159: a whole-file replacement names the revision it replaces.
                  revision: fileRevision(PASSING['src/add.mjs']),
                }),
              ],
            }
          : { content: 'Changed add.' };
      const run = AgentRun.parse(
        (
          await rustAlice
            .post(
              `/v1/tasks/${taskId}/runs`,
              { agentId, baselineCheckId: passed.id, expectedRepositoryId: id },
              h,
            )
            .expect(202)
        ).body,
      );
      expect(run).toMatchObject({ baselineCheckId: passed.id, baselineSha: tested });
      // The branch advances after authorization: the worker's (or pool's) own read of the
      // repository at preparation already sees the new head.
      let advanced = '';
      let seen = '';
      hooks.getRepository = async (args, real) => {
        if (!advanced) advanced = s.root.commit('acme', name, { 'NOTES.md': 'advanced\n' });
        const info = (await real(...args)) as { headSha: string };
        seen = info.headSha;
        return info;
      };
      const [row] = await q<{ baseline_check_id: string; baseline_sha: string }>(
        'SELECT baseline_check_id, baseline_sha FROM agent_runs WHERE id = $1',
        [run.id],
      );
      expect(row).toEqual({ baseline_check_id: passed.id, baseline_sha: tested });
      const queued = await q<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'RUN_QUEUED'`,
        [run.id],
      );
      expect(queued[0]!.payload).toMatchObject({ baselineCheckId: passed.id, baselineSha: tested });

      const done = AgentRun.parse(await finished(run.id));
      hooks = {};
      expect(done.failureReason ?? '').not.toMatch(/baseline/);
      expect(advanced).not.toBe('');
      expect(seen).toBe(advanced);
      expect(advanced).not.toBe(tested);
      const ws = await prepared(run.id);
      expect(ws).toMatchObject({
        baseSha: tested,
        testedBaseline: { checkId: passed.id, sha: tested },
        ...(path === 'pooled' ? { workerPool: true } : {}),
      });
      expect(s.tarballs).not.toContain(advanced);
      // The pull request is built on the tested commit, and its own (failing) tests decide it.
      expect(s.commits.map((c) => c.baseSha)).toEqual([tested]);
      const reports = (
        await q<{ payload: { report?: { outcome: string; passed: boolean } } }>(
          `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'SANDBOX_EXECUTED' ORDER BY seq`,
          [run.id],
        )
      ).map((e) => e.payload.report);
      expect(reports.at(-1)).toMatchObject({ outcome: 'failed', passed: false });
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]!.draft).toBe(true);
      const evidence = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${taskId}/evidence`, h).expect(200)).body,
      ).evidence;
      expect(JSON.stringify(evidence)).not.toContain(passed.id);
      expect(
        evidence.some((e) => e.evidenceType === 'provider_test' && /passed/i.test(e.summary)),
      ).toBe(false);
    }, 400_000);

  it('a pinned commit that cannot be downloaded stops the run before its first model call', async () => {
    const { id, s } = await repository('baseline-gone', PASSING);
    const taskId = await codingTask(id, 'Gone');
    const passed = await check(taskId, ids.hosted!);
    const tested = passed.commitSha;
    script = () => ({ content: 'should never be asked' });
    modelCalls.n = 0;
    const run = AgentRun.parse((await start(taskId, ids.hosted!, passed.id).expect(202)).body);
    expect(run.baselineSha).toBe(tested);
    hooks.downloadTarball = async (args, real) => {
      if (args[0] === tested) throw new ProviderError('Not Found', 404, false);
      return real(...args);
    };
    try {
      const done = AgentRun.parse(await finished(run.id));
      expect(done.state).toBe('failed');
      expect(done.failureReason).toMatch(/tested baseline .* could not be prepared/);
    } finally {
      hooks = {};
    }
    expect(modelCalls.n).toBe(0);
    expect(await prepared(run.id)).toBeUndefined();
    expect(s.pulls).toHaveLength(0);
  }, 400_000);
});
