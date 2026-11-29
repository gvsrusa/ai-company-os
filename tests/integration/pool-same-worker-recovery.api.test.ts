import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued, WorkerPoolJob } from '@aicos/contracts';
import type { ChatMessage, ModelResponse } from '@aicos/agent-runtime';
import { poolJobRelease } from '@aicos/domain';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import {
  createPoolActivities,
  PoolJobError,
  poolJobHandler,
  type PoolActivities,
} from '../../apps/worker/src/pool.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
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
 * ADR-0132: a lost private working copy is rebuilt by the worker that runs the pending
 * workspace operation, in one job. Two private workers share ONE pool token but have SEPARATE
 * disks (each its own temporary workspace root). The lease protocol is driven by the test over
 * the real HTTPS endpoints so it decides which worker executes each leased job (alternating
 * pollers, deterministically); each worker runs the real pool activities. Real PostgreSQL,
 * Keycloak tokens, Temporal, the platform worker, real git fixtures and the Docker sandbox.
 *
 * Also ADR-0132 item 1 end to end: with only a 0.3.x worker polling, a coding run waits at its
 * first workspace operation and fails naming it, with no test, branch, pull request or
 * publication evidence.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
let agentId = '';
let pool: { id: string; token: string };
const taskQueue = `same-worker-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
const roots: string[] = [];

type Step = Partial<ModelResponse>;
let script: (step: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script(messages.filter((m) => m.role === 'assistant').length, messages),
  );

const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const VALUE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'final'));",
  '',
].join('\n');
const BASE_FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': VALUE_TEST,
  'README.md': 'fixture\n',
};
const FINAL = "export const v = 'final';\n";

/** A private worker of the pool with its own disk. */
interface PrivateWorker {
  name: string;
  root: string;
  acts: PoolActivities;
  dir: (runId: string) => string;
}
function privateWorker(name: string): PrivateWorker {
  const root = mkdtempSync(path.join(tmpdir(), `aicos-same-worker-${name}-`));
  roots.push(root);
  return {
    name,
    root,
    acts: createPoolActivities({
      tenantId: tenant,
      modelFor: () => modelFor(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
      workspaceRoot: root,
    }),
    dir: (runId) => path.join(root, runId),
  };
}
const wipe = (w: PrivateWorker, runId: string) =>
  Promise.all(
    ['', '.state.json'].map((x) => rm(`${w.dir(runId)}${x}`, { recursive: true, force: true })),
  );

type Job = ReturnType<typeof WorkerPoolJob.parse>;
type Answer = { path: 'result' | 'fail'; body: Record<string, unknown> };
async function execute(w: PrivateWorker, job: Job): Promise<Answer> {
  try {
    const result = await poolJobHandler(w.acts, job.kind)(job.input, new AbortController().signal);
    return { path: 'result', body: { result } };
  } catch (e) {
    return e instanceof PoolJobError
      ? { path: 'fail', body: { errorType: e.type, message: e.message, retryable: e.retryable } }
      : { path: 'fail', body: { errorType: 'PoolJobFailed', message: String(e), retryable: true } };
  }
}
const answer = (job: Job, a: Answer) =>
  api.anon
    .post(`/v1/worker-pools/jobs/${job.jobId}/${a.path}`, { leaseId: job.leaseId, ...a.body })
    .set('Authorization', `Bearer ${pool.token}`);

/**
 * The pool's pollers, driven by the test: each leased job is handed to `handle`, which runs it
 * on a worker of its choice and returns the answer to send, or null to send none (a worker
 * killed before submitting). Every leased job is logged.
 */
function drive(version: string, handle: (job: Job) => Promise<Answer | null>) {
  let stopped = false;
  const leased: Job[] = [];
  const loop = (async () => {
    while (!stopped) {
      const r = await api.anon
        .post('/v1/worker-pools/jobs/lease', { version, waitSeconds: 1 })
        .set('Authorization', `Bearer ${pool.token}`);
      if (r.status !== 200) continue;
      const job = WorkerPoolJob.parse(r.body);
      leased.push(job);
      const a = await handle(job);
      if (a) await answer(job, a);
    }
  })();
  const stop = async () => {
    stopped = true;
    await loop;
  };
  stops.push(stop);
  return { leased, stop };
}
const isRecovery = (j: Job) => 'recovery' in j.input;
const toolName = (j: Job) => (j.input as { name?: string }).name;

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
  const s = repoStandIn('acme', name, BASE_FILES);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}
async function startRun(repositoryId: string, title: string) {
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
  return AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.body.id}/runs`, { agentId }, h).expect(202)).body,
  ).id;
}
const finished = async (runId: string) =>
  AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      runId,
      (r) => r.state !== 'queued' && r.state !== 'running',
      240_000,
    ),
  );
function lastTool(messages: ChatMessage[]): Record<string, unknown> {
  const m = [...messages].reverse().find((x) => x.role === 'tool')!;
  return JSON.parse(m.content.split('\n')[1]!) as Record<string, unknown>;
}
const heartbeat = (version: string) =>
  api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
/** What a run left as evidence of testing or publishing. */
async function evidence(runId: string, s: RepoStandIn) {
  const ev = await eventsOf(runId);
  return {
    sandbox: ev.filter((e) => e.type === 'SANDBOX_EXECUTED').length,
    opened: ev.filter((e) => e.type === 'PR_OPENED').length,
    testLogs: (await q(`SELECT id FROM artifacts WHERE run_id = $1 AND kind = 'test_log'`, [runId]))
      .length,
    prs: (await q('SELECT id FROM pull_requests WHERE run_id = $1', [runId])).length,
    branches: git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/aicos/')
      .split('\n')
      .filter(Boolean).length,
    pulls: s.pulls.length,
  };
}
const succeededTools = async (runId: string, tool: string) =>
  (await eventsOf(runId)).filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === tool);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor, poolPickupSeconds: 8 });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'same-worker-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: [
          'task_details',
          'workspace_read',
          'workspace_write',
          'workspace_list',
          'run_tests',
        ],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 10,
        maxToolCalls: 10,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}SW_GH_TOKEN`;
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
  const issued = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Shared token' }, h)
        .expect(201)
    ).body,
  );
  pool = { id: issued.id, token: issued.token! };
  await heartbeat(PRIVATE_WORKER_VERSION);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'two-disk-engineer',
          name: 'two-disk-engineer',
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
          workerPoolId: pool.id,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** write FINAL → read it → run the tests → final answer. */
const writeReadTest = (seen: Record<string, unknown>[]) => (step: number, m: ChatMessage[]) => {
  if (step > 0) seen.push(lastTool(m));
  switch (step) {
    case 0:
      // ADR-0159: a whole-file replacement names the revision it replaces.
      return {
        toolCalls: [
          call('workspace_write', {
            path: 'src/value.mjs',
            content: FINAL,
            revision: fileRevision(BASE_FILES['src/value.mjs']),
          }),
        ],
      };
    case 1:
      return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
    case 2:
      return { toolCalls: [call('run_tests')] };
    default:
      return { content: 'Done.' };
  }
};

describe.skipIf(!dockerUp)(
  'a lost working copy is recovered on the worker that uses it (ADR-0132)',
  () => {
    it('two workers, one token, separate disks: the recovered read and test see the last committed write', async () => {
      const { id, s } = await repository('two-disks');
      const w1 = privateWorker('w1');
      const w2 = privateWorker('w2');
      const seen: Record<string, unknown>[] = [];
      script = writeReadTest(seen);
      let runId = '';
      const ran: string[] = [];
      let flip = 0;
      const d = drive(PRIVATE_WORKER_VERSION, async (job) => {
        let w: PrivateWorker;
        if (job.kind === 'prepare_workspace' || toolName(job) === 'workspace_write') w = w1;
        else if (isRecovery(job)) {
          // The worker that did NOT report the loss, restarted with an empty disk: it rebuilds.
          w = ran.at(-1) === 'w2' ? w1 : w2;
          await wipe(w, runId);
        } else if (job.kind === 'workspace_tool' || job.kind === 'run_tests')
          w = w2; // no copy
        else w = flip++ % 2 === 0 ? w1 : w2; // model steps and publication alternate
        ran.push(w.name);
        return execute(w, job);
      });
      runId = await startRun(id, 'Two disks');
      const r = await finished(runId);
      await d.stop();
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(seen[0]).toMatchObject({ written: 'src/value.mjs' });
      // The read and the test ran on a rebuilt copy holding the committed write.
      expect(seen[1]).toMatchObject({ path: 'src/value.mjs', content: FINAL });
      expect(seen[2]).toMatchObject({ outcome: 'passed', tests: 1 });
      // One logical outcome per call; one preparation only; each recovery is one job.
      expect(await succeededTools(runId, 'workspace_read')).toHaveLength(1);
      expect(await succeededTools(runId, 'run_tests')).toHaveLength(1);
      const jobs = d.leased.filter((j) => j.kind !== 'model_step');
      expect(jobs.filter((j) => j.kind === 'prepare_workspace')).toHaveLength(1);
      const recoveries = jobs.filter(isRecovery);
      expect(recoveries.map(toolName)).toEqual(['workspace_read', 'run_tests']);
      for (const j of recoveries) {
        // ADR-0159: on a 1.0.0 worker the rebuild carries the latest content and its manifest.
        const rec = (
          j.input as {
            recovery: {
              files: { path: string; content: string }[];
              manifest: { history: { path: string; sha256: string }[] };
              writes?: unknown;
            };
          }
        ).recovery;
        expect(rec.writes).toBeUndefined();
        expect(rec.files).toEqual([{ path: 'src/value.mjs', content: FINAL }]);
        expect(rec.manifest.history).toEqual([
          { path: 'src/value.mjs', sha256: fileRevision(FINAL) },
        ]);
        expect(j.attempt).toBe(1);
      }
      const rows = await q<{ kind: string; attempts: number; status: string }>(
        `SELECT kind, attempts, status FROM pool_jobs WHERE run_id = $1 AND input ? 'recovery'`,
        [runId],
      );
      expect(rows).toEqual([
        { kind: 'workspace_tool', attempts: 1, status: 'completed' },
        { kind: 'run_tests', attempts: 1, status: 'completed' },
      ]);
      // Published exactly the committed write.
      expect(s.pulls).toHaveLength(1);
      expect(s.show(s.pulls[0]!.headSha, 'src/value.mjs')).toBe(FINAL.trim());
    }, 300_000);

    it('the recovering worker killed between reconstruction and submission: the retry commits one result; the late answer is refused', async () => {
      const { id } = await repository('killed');
      const w1 = privateWorker('k1');
      const w2 = privateWorker('k2');
      const seen: Record<string, unknown>[] = [];
      script = writeReadTest(seen);
      let killed: Job | null = null;
      let killedAnswer: Answer | null = null;
      let runId = '';
      const d = drive(PRIVATE_WORKER_VERSION, async (job) => {
        if (isRecovery(job) && toolName(job) === 'workspace_read' && !killed) {
          // k1 rebuilds and reads, then dies before it submits; its lease runs out.
          await wipe(w1, runId);
          killedAnswer = await execute(w1, job);
          killed = job;
          await q(
            `UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
            [job.jobId],
          );
          return null;
        }
        if (isRecovery(job)) return execute(w2, job);
        if (
          (job.kind === 'workspace_tool' || job.kind === 'run_tests') &&
          toolName(job) !== 'workspace_write'
        )
          return execute(w2, job); // w2 has no copy: lost
        return execute(w1, job);
      });
      runId = await startRun(id, 'Killed');
      const r = await finished(runId);
      await d.stop();
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(killedAnswer).toMatchObject({ path: 'result', body: { result: { status: 'read' } } });
      // The retry (second lease of the same job, on k2's own disk) gave the one committed result.
      const again = d.leased.filter((j) => j.jobId === killed!.jobId);
      expect(again.map((j) => j.attempt)).toEqual([1, 2]);
      expect(seen[1]).toMatchObject({ path: 'src/value.mjs', content: FINAL });
      expect(await succeededTools(runId, 'workspace_read')).toHaveLength(1);
      // The killed worker's late answer is refused under its lost lease.
      await answer(killed!, killedAnswer!).expect(409);
      expect(await succeededTools(runId, 'workspace_read')).toHaveLength(1);
    }, 300_000);

    for (const damage of ['corrupt artifact', 'cancelled run', 'expired lease'] as const)
      it(`${damage}: no successful result for the pending operation`, async () => {
        const { id, s } = await repository(`fail-${damage.replace(' ', '-')}`);
        const w1 = privateWorker(`f1-${damage[0]}`);
        const w2 = privateWorker(`f2-${damage[0]}`);
        const seen: Record<string, unknown>[] = [];
        script = writeReadTest(seen);
        let runId = '';
        const late: { job: Job; a: Answer }[] = [];
        const d = drive(PRIVATE_WORKER_VERSION, async (job) => {
          if (
            job.kind === 'workspace_tool' &&
            toolName(job) === 'workspace_read' &&
            !isRecovery(job)
          ) {
            if (damage === 'corrupt artifact') {
              await q('ALTER TABLE artifacts DISABLE TRIGGER artifacts_immutable');
              try {
                await q(
                  `UPDATE artifacts SET bytes = convert_to(repeat('x', size_bytes), 'UTF8') WHERE run_id = $1 AND kind = 'file_content'`,
                  [runId],
                );
              } finally {
                await q('ALTER TABLE artifacts ENABLE TRIGGER artifacts_immutable');
              }
            }
            return execute(w2, job); // lost
          }
          if (isRecovery(job)) {
            const a = await execute(w1, job);
            if (damage === 'cancelled run') {
              await alice.post(`/v1/agent-runs/${runId}/cancel`, {}, h).expect(202);
              late.push({ job, a });
              return null;
            }
            // expired lease: the worker never answers; every lease runs out.
            late.push({ job, a });
            await q(
              `UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`,
              [job.jobId],
            );
            return null;
          }
          return execute(w1, job);
        });
        runId = await startRun(id, `Fail ${damage}`);
        const r = await finished(runId);
        await d.stop();
        expect(r.state).toBe(damage === 'cancelled run' ? 'cancelled' : 'failed');
        if (damage === 'corrupt artifact') {
          expect(r.failureReason).toMatch(/WorkspaceRecordInvalid/);
          expect(d.leased.filter(isRecovery)).toEqual([]);
        }
        if (damage === 'expired lease') {
          expect(r.failureReason).toMatch(/PoolJobExpired|3 times/);
          expect(late).toHaveLength(3);
        }
        for (const { job, a } of late) expect((await answer(job, a)).status).toBe(409);
        expect(await succeededTools(runId, 'workspace_read')).toEqual([]);
        expect(await evidence(runId, s)).toMatchObject({
          opened: 0,
          prs: 0,
          branches: 0,
          pulls: 0,
        });
      }, 300_000);

    it('only a 0.3.x worker polling: the run fails at its first workspace operation, naming it, with no test or publication evidence', async () => {
      const { id, s } = await repository('old-only');
      const w1 = privateWorker('old');
      script = writeReadTest([]);
      // Readiness passed with a compatible heartbeat; only an old worker is left to poll.
      await heartbeat(PRIVATE_WORKER_VERSION);
      const OLD = 'aicos-private-worker/0.3.4';
      const d = drive(OLD, (job) => execute(w1, job));
      const runId = await startRun(id, 'Old only');
      const r = await finished(runId);
      await d.stop();
      expect(r.state).toBe('failed');
      expect(r.failureReason).toContain(
        // ADR-0159: the guarded write needs the release of its precondition.
        `PoolWorkerOutdated: pool_worker_outdated: no private worker of the pool at ${poolJobRelease(['write_precondition'])} or later took the workspace write`,
      );
      expect(r.failureReason).toContain(OLD);
      expect(r.failureReason).not.toMatch(/output allowance/);
      // It took what it supports (preparation, the model step) and never the write.
      expect(d.leased.map((j) => j.kind).sort()).toEqual(['model_step', 'prepare_workspace']);
      const rows = await q<{ operation: string; attempts: number; leased_at: Date | null }>(
        `SELECT operation, attempts, leased_at FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool'`,
        [runId],
      );
      expect(rows).toEqual([{ operation: 'workspace_write', attempts: 0, leased_at: null }]);
      expect(await succeededTools(runId, 'workspace_write')).toEqual([]);
      expect(await evidence(runId, s)).toEqual({
        sandbox: 0,
        opened: 0,
        testLogs: 0,
        prs: 0,
        branches: 0,
        pulls: 0,
      });
    }, 300_000);
  },
);
