import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunIntent,
  TaskDetail,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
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

/**
 * ADR-0179 "Repository change required" on both execution paths (the platform worker and an
 * in-process private pool over the HTTPS job protocol), with real PostgreSQL, Keycloak tokens,
 * Temporal, the real Docker sandbox and real git fixtures (the GitHub API is a stand-in):
 *
 * 1. The choice is pinned at start and on a deferred start (run intent); refused without a
 *    repository or a workspace write; other tenant 404, auditor 403, wrong type 400; the runtime
 *    roles cannot change it.
 * 2. An empty final answer gets one correction (then an edit publishes once); empty twice, a full
 *    revert, a file created and deleted again, or no allowance left fail the run with the agent's
 *    explanation and nothing written; a deletion-only change is a change; a cancellation during
 *    the correction ends cancelled; without the option an empty run still goes to review.
 * 3. An older private worker never gets the work (the run ends at start; the lease passes a
 *    publish job that must be judged over).
 * 4. Histories recorded before the change, and the ones recorded here, replay unchanged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let idle: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let idleAlice: ApiClient;
let carol: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
let currentRun = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const taskQueue = `change-required-${randomUUID()}`;
const idleQueue = `change-required-idle-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'nothing' });
const modelCalls = { n: 0 };
/** What the model was told after each of its answers (the correction message, when sent). */
const told: string[] = [];
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    const last = messages.at(-1);
    if (last?.role === 'user') told.push(last.content);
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
            const fn = svc[prop as string];
            if (!fn) throw new Error(`no stand-in for ${String(prop)}`);
            return fn(owner, name, ...rest);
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
const inADay = () => new Date(Date.now() + 86_400_000).toISOString();
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);

const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  '',
].join('\n');
const OLD_DOC = 'This document is obsolete.\n';
const BROKEN = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'test/add.test.mjs': ADD_TEST,
  'docs/old.md': OLD_DOC,
};
const FIXED = 'export const add = (a, b) => a + b;\n';
const BROKEN_REV = fileRevision(BROKEN['src/add.mjs']);
const FIXED_REV = fileRevision(FIXED);
const OLD_REV = fileRevision(OLD_DOC);
const fix = call('workspace_write', { path: 'src/add.mjs', content: FIXED, revision: BROKEN_REV });

async function repository(name: string, files: Record<string, string> = BROKEN) {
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

async function agent(slug: string, workerPoolId: string | null = null, tools?: string[]) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: tools ?? [
            'workspace_read',
            'workspace_write',
            'workspace_list',
            'run_tests',
          ],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function codingTask(repositoryId: string | null, title: string, ready = true) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      {
        title,
        description: 'Change it.',
        acceptanceCriteria: ['Tests pass'],
        ...(repositoryId ? { repositoryId } : {}),
      },
      h,
    )
    .expect(201);
  if (ready)
    await alice
      .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
      .expect(200);
  return t.body.id as string;
}

const finished = (runId: string, timeoutMs = 240_000) =>
  waitForRun(alice, tenant, runId, (r) => r.state !== 'queued' && r.state !== 'running', timeoutMs);

async function run(
  taskId: string,
  agentId: string,
  opts: { repositoryChangeRequired?: boolean; testRepair?: boolean } = {
    repositoryChangeRequired: true,
  },
) {
  modelCalls.n = 0;
  told.length = 0;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId, ...opts }, h).expect(202)).body,
  );
  currentRun = started.id;
  expect(started.repositoryChangeRequired).toBe(opts.repositoryChangeRequired === true);
  return AgentRun.parse(await finished(started.id));
}

const missingOf = async (runId: string) =>
  (await eventsOf(runId)).filter((e) => e.type === 'REPOSITORY_CHANGE_MISSING');

/** Nothing reached the repository: no branch, no commit, no pull request. */
async function nothingWritten(s: RepoStandIn, runId: string) {
  expect(s.pulls).toHaveLength(0);
  expect(s.commits).toHaveLength(0);
  expect(git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/')).toBe('refs/heads/main');
  expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [runId])).toEqual([]);
  // Nothing was tested either: the judgement comes before any verification.
  expect(
    (await eventsOf(runId)).filter(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    ),
  ).toEqual([]);
}

/** The run failed with the agent's explanation; the task did not go to review. */
async function expectFailedEmpty(r: AgentRun, s: RepoStandIn, explanation: string) {
  expect(r.state, r.failureReason ?? '').toBe('failed');
  expect(r.outcome).toBe('failed');
  expect(r.failureReason).toMatch(
    /^repository_change_missing: the run requires a repository change/,
  );
  expect(r.output).toContain(explanation);
  expect(r.output).toContain(
    'No repository change was made, so nothing was published and the task did not go to review.',
  );
  expect((await detail(r.taskId)).task.state).toBe('failed');
  await nothingWritten(s, r.id);
  const missing = await missingOf(r.id);
  // ADR-0184: the terminal event cites the decision that ended the run (this run's own).
  const terminal = (await eventsOf(r.id)).filter((e) => e.type === 'RUN_FAILED');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.payload.repositoryChangeMissing).toEqual({ seq: missing.at(-1)?.seq });
  expect(missing.at(-1)?.payload.correction).toBe('none');
  expect(terminal[0]?.payload).not.toHaveProperty('publicationWithheld');
  failedEmpty.push(r.id);
  return missing;
}
/** ADR-0184: the runs that ended with a missing repository change, in start order. */
const failedEmpty: string[] = [];

async function pool(name: string, version: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  const token = issued.token ?? '';
  tokens[name] = token;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token,
    version,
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
  return issued.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  // Runs started through this API are dispatched to a queue no worker serves: they stay queued.
  idle = await startApi(db, { taskQueue: idleQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  idleAlice = await idle.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'change-required-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'change-required-other') };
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
        maxSteps: 8,
        maxToolCalls: 8,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}CHANGE_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-engineer');
  ids.pooled = await agent('pool-engineer', await pool('Pool', PRIVATE_WORKER_VERSION));
  ids.older = await agent('older-pool-engineer', await pool('Older', 'aicos-private-worker/1.3.0'));
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await idle?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('the choice is pinned at start (ADR-0179)', () => {
  it('pinned on the run and in RUN_QUEUED; never changed later; refused without a repository or a workspace write; other tenant 404, auditor 403, wrong type 400', async () => {
    const { id } = await repository('change-pin');
    const taskId = await codingTask(id, 'Pinned');
    const body = { agentId: ids.hosted, repositoryChangeRequired: true };
    await carol.post(`/v1/tasks/${taskId}/runs`, body, h).expect(403);
    await bob.post(`/v1/tasks/${taskId}/runs`, body, bh).expect(404);
    await alice
      .post(`/v1/tasks/${taskId}/runs`, { ...body, repositoryChangeRequired: 'yes' }, h)
      .expect(400);
    const noRepo = await codingTask(null, 'No repository');
    const r1 = await alice.post(`/v1/tasks/${noRepo}/runs`, body, h).expect(409);
    expect(r1.body.code).toBe('repository_change_unavailable');
    const reader = await agent('reader', null, ['task_details', 'workspace_read']);
    const r2 = await alice
      .post(`/v1/tasks/${taskId}/runs`, { ...body, agentId: reader }, h)
      .expect(409);
    expect(r2.body.code).toBe('repository_change_unavailable');
    expect(await q('SELECT 1 FROM agent_runs WHERE task_id = ANY($1)', [[taskId, noRepo]])).toEqual(
      [],
    );

    script = (step) => (step === 0 ? { content: 'Nothing to do.' } : fixed(step));
    const r = await run(taskId, ids.hosted ?? '');
    expect(r.repositoryChangeRequired).toBe(true);
    const queued = (await eventsOf(r.id)).find((e) => e.type === 'RUN_QUEUED');
    expect(queued?.payload.repositoryChangeRequired).toBe(true);
    const audit = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'agent_run.queued'`,
      [r.id],
    );
    expect(audit[0]?.event_metadata).toMatchObject({ repositoryChangeRequired: true });
    for (const role of ['app_runtime', 'aicos_worker']) {
      await db.su.query('BEGIN');
      try {
        await db.su.query(`SET LOCAL ROLE ${role}`);
        await expect(
          db.su.query('UPDATE agent_runs SET repository_change_required = false WHERE id = $1', [
            r.id,
          ]),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await db.su.query('ROLLBACK');
      }
    }
    // Another tenant cannot read the run.
    await bob.get(`/v1/agent-runs/${r.id}`, bh).expect(404);
    // Default: off, and an empty coding run still goes to review (a text-only investigation).
    script = () => ({ content: 'The code already does this; nothing to change.' });
    const off = await codingTask(id, 'Default off');
    const offRun = await run(off, ids.hosted ?? '', {});
    expect(offRun.repositoryChangeRequired).toBe(false);
    expect(offRun.state, offRun.failureReason ?? '').toBe('succeeded');
    expect(offRun.output).toContain('No files were changed, so no pull request was opened.');
    expect((await detail(off)).task.state).toBe('in_review');
    expect(await missingOf(offRun.id)).toEqual([]);
    expect(
      (await eventsOf(offRun.id)).find((e) => e.type === 'RUN_QUEUED')?.payload,
    ).not.toHaveProperty('repositoryChangeRequired');
  }, 300_000);

  it('a deferred start (run intent) pins the choice: persisted at authorization, immutable, refused where no run could change a repository, and carried to the run it starts', async () => {
    const { id } = await repository('change-deferred');
    const gate = await codingTask(null, 'Gate of deferred', false);
    const taskId = await codingTask(id, 'Deferred change', false);
    await alice
      .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: gate, reason: 'needs it' }, h)
      .expect(201);
    const v = (await detail(taskId)).task.version;
    const body = { agentId: ids.hosted, expiresAt: inADay(), repositoryChangeRequired: true };
    await carol.put(`/v1/tasks/${taskId}/run-intent`, body, ifm(v)).expect(403);
    await bob
      .put(`/v1/tasks/${taskId}/run-intent`, body, { ...bh, 'If-Match': `"${v}"` })
      .expect(404);
    await alice.put(`/v1/tasks/${taskId}/run-intent`, body, ifm(v + 1)).expect(412);
    await alice
      .put(`/v1/tasks/${taskId}/run-intent`, { ...body, repositoryChangeRequired: 1 }, ifm(v))
      .expect(400);
    const reader = await agent('deferred-reader', null, ['task_details', 'workspace_read']);
    const refused = await alice
      .put(`/v1/tasks/${taskId}/run-intent`, { ...body, agentId: reader }, ifm(v))
      .expect(409);
    expect(refused.body.code).toBe('repository_change_unavailable');
    const intent = RunIntent.parse(
      (await alice.put(`/v1/tasks/${taskId}/run-intent`, body, ifm(v)).expect(200)).body,
    );
    expect(intent.repositoryChangeRequired).toBe(true);
    expect((await detail(taskId)).runIntent).toMatchObject({
      id: intent.id,
      repositoryChangeRequired: true,
    });
    // The term is fixed: the runtime role holds no UPDATE on it, and the guard refuses it.
    await db.su.query('BEGIN');
    try {
      await db.su.query('SET LOCAL ROLE app_runtime');
      await expect(
        db.su.query(
          'UPDATE task_run_intents SET repository_change_required = false WHERE id = $1',
          [intent.id],
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await db.su.query('ROLLBACK');
    }
    await expect(
      q('UPDATE task_run_intents SET repository_change_required = false WHERE id = $1', [
        intent.id,
      ]),
    ).rejects.toThrow(/keeps its scope and terms/);
    // The gate clears: the deferred run starts pinned with the choice.
    script = (step) => (step === 0 ? { content: 'Nothing to do.' } : fixed(step));
    modelCalls.n = 0;
    told.length = 0;
    await alice
      .post(
        `/v1/tasks/${gate}/transitions`,
        { to: 'cancelled', reason: 'not needed' },
        ifm((await detail(gate)).task.version),
      )
      .expect(200);
    const [row] = await q<{ id: string; repository_change_required: boolean }>(
      'SELECT id, repository_change_required FROM agent_runs WHERE task_id = $1',
      [taskId],
    );
    expect(row?.repository_change_required).toBe(true);
    const r = AgentRun.parse(await finished(row?.id ?? ''));
    expect(r.repositoryChangeRequired).toBe(true);
    // It behaves as a direct start: the empty answer was corrected, then the edit published.
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect((await missingOf(r.id)).map((m) => m.payload.correction)).toEqual(['offered']);
  }, 300_000);
});

/** After the correction: the fix, then the final answer. */
const fixed = (step: number): Step => (step === 1 ? { toolCalls: [fix] } : { content: 'Fixed.' });

describe.skipIf(!dockerUp)('an empty deliverable is caught before review (ADR-0179)', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: empty, then an edit: one correction, then exactly one pull request`, async () => {
      const { id, s } = await repository(`change-then-edit-${mode}`);
      script = (step) =>
        step === 0 ? { content: 'I looked; the code already works.' } : fixed(step);
      const taskId = await codingTask(id, `Then edit ${mode}`);
      const r = await run(taskId, ids[mode] ?? '');
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(modelCalls.n).toBe(3);
      expect(told.some((t) => t.startsWith('repository_change_missing: this task requires'))).toBe(
        true,
      );
      const missing = await missingOf(r.id);
      expect(missing).toHaveLength(1);
      expect(missing[0]?.payload).toMatchObject({ correction: 'offered', operations: 0, paths: 0 });
      expect(missing[0]?.payload).not.toHaveProperty('afterCorrection');
      expect(s.pulls).toHaveLength(1);
      expect(s.commits).toHaveLength(1);
      expect(s.show(s.pulls[0]?.headSha ?? '', 'src/add.mjs')).toBe(FIXED.trim());
      expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toHaveLength(1);
      expect((await detail(taskId)).task.state).toBe('in_review');
    }, 300_000);

    it(`${mode}: empty twice: the run fails with the agent's explanation, nothing written`, async () => {
      const { id, s } = await repository(`change-twice-${mode}`);
      script = (step) =>
        step === 0
          ? { content: 'I looked; the code already works.' }
          : { content: 'There is genuinely nothing to change: add() is correct.' };
      const r = await run(await codingTask(id, `Twice ${mode}`), ids[mode] ?? '');
      expect(modelCalls.n).toBe(2);
      const missing = await expectFailedEmpty(
        r,
        s,
        'There is genuinely nothing to change: add() is correct.',
      );
      expect(r.failureReason).toContain('again after its one correction');
      expect(missing.map((m) => [m.payload.correction, m.payload.afterCorrection])).toEqual([
        ['offered', undefined],
        ['none', true],
      ]);
      // Nothing was written, so no private publish job was ever needed.
      expect(
        await q(`SELECT 1 FROM pool_jobs WHERE run_id = $1 AND kind = 'publish'`, [r.id]),
      ).toEqual([]);
    }, 300_000);

    it(`${mode}: a write followed by a full revert is no change`, async () => {
      const { id, s } = await repository(`change-revert-${mode}`);
      const revert = (step: number): Step =>
        step === 0 || step === 2
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: FIXED,
                  revision: BROKEN_REV,
                }),
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: BROKEN['src/add.mjs'],
                  revision: FIXED_REV,
                }),
              ],
            }
          : { content: step === 1 ? 'Tried a fix, put it back.' : 'Reverted again; leaving it.' };
      script = revert;
      const r = await run(await codingTask(id, `Revert ${mode}`), ids[mode] ?? '');
      expect(modelCalls.n).toBe(4);
      const missing = await expectFailedEmpty(r, s, 'Reverted again; leaving it.');
      expect(missing.map((m) => m.payload)).toMatchObject([
        { correction: 'offered', operations: 2, paths: 1 },
        { correction: 'none', operations: 4, paths: 1, afterCorrection: true },
      ]);
      // The two decisions are bound to the same recorded tree: the base itself.
      expect(missing[0]?.payload.revision).toBe(missing[1]?.payload.revision);
      if (mode === 'pooled') {
        const jobs = await q<{ needs: string[]; input: Record<string, unknown> }>(
          `SELECT needs, input FROM pool_jobs WHERE run_id = $1 AND kind = 'publish' ORDER BY seq`,
          [r.id],
        );
        expect(jobs).toHaveLength(2);
        for (const j of jobs) {
          expect(j.needs).toContain('require_change');
          expect(j.input.requireChange).toBe(true);
        }
      }
    }, 300_000);

    it(`${mode}: a deletion-only change is a change and is published`, async () => {
      const { id, s } = await repository(`change-delete-${mode}`);
      script = (step) =>
        step === 0
          ? { toolCalls: [call('workspace_delete', { path: 'docs/old.md', revision: OLD_REV })] }
          : { content: 'Removed the obsolete document.' };
      const r = await run(await codingTask(id, `Delete ${mode}`), ids[mode] ?? '');
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(modelCalls.n).toBe(2);
      expect(await missingOf(r.id)).toEqual([]);
      expect(s.pulls).toHaveLength(1);
      expect(
        spawnSync('git', ['cat-file', '-e', `${s.pulls[0]?.headSha ?? ''}:docs/old.md`], {
          cwd: s.dir,
        }).status,
      ).not.toBe(0);
    }, 300_000);

    it(`${mode}: no allowance left for a correction: the run fails at once`, async () => {
      const { id, s } = await repository(`change-exhausted-${mode}`);
      // Every tool call of the run is spent on listings; the final answer has none left.
      script = (step) =>
        step === 0
          ? {
              toolCalls: Array.from({ length: 8 }, (_v, i) =>
                call('workspace_list', { path: i % 2 ? 'src' : 'test' }),
              ),
            }
          : { content: 'Looked around; nothing to change.' };
      const r = await run(await codingTask(id, `Exhausted ${mode}`), ids[mode] ?? '');
      expect(modelCalls.n).toBe(2);
      const missing = await expectFailedEmpty(r, s, 'Looked around; nothing to change.');
      expect(r.failureReason).toContain('no model step or tool call remained for a correction');
      expect(missing.map((m) => m.payload.correction)).toEqual(['none']);
      expect(missing[0]?.payload).not.toHaveProperty('afterCorrection');
    }, 300_000);
  }

  it('hosted: a file created and deleted again is no change', async () => {
    const { id, s } = await repository('change-create-delete');
    script = (step) =>
      step === 0 || step === 2
        ? {
            toolCalls: [
              call('workspace_write', { path: `tmp${step}.md`, content: 'scratch\n' }),
              call('workspace_delete', {
                path: `tmp${step}.md`,
                revision: fileRevision('scratch\n'),
              }),
            ],
          }
        : { content: 'Cleaned up my scratch file.' };
    const r = await run(await codingTask(id, 'Create and delete'), ids.hosted ?? '');
    const missing = await expectFailedEmpty(r, s, 'Cleaned up my scratch file.');
    expect(missing.map((m) => m.payload)).toMatchObject([
      { correction: 'offered', operations: 2, paths: 1 },
      { correction: 'none', operations: 4, paths: 2 },
    ]);
  }, 300_000);

  it('hosted: a cancellation during the correction ends cancelled; nothing published', async () => {
    const { id, s } = await repository('change-cancel');
    script = (step) => {
      if (step === 0) return { content: 'Nothing needed.' };
      alice.post(`/v1/agent-runs/${currentRun}/cancel`, {}, h).then(
        () => undefined,
        () => undefined,
      );
      return { content: 'Still nothing needed.', delayMs: 4000 };
    };
    const r = await run(await codingTask(id, 'Cancelled correction'), ids.hosted ?? '');
    expect(r.state).toBe('cancelled');
    expect(modelCalls.n).toBe(2);
    expect((await missingOf(r.id)).map((m) => m.payload.correction)).toEqual(['offered']);
    await nothingWritten(s, r.id);
  }, 240_000);

  it('the correction and a repair compose: a test repair after the correction still publishes once', async () => {
    const { id, s } = await repository('change-with-repair');
    const STILL = 'export const add = (a, b) => a * b;\n';
    script = (step) =>
      step === 0
        ? { content: 'Nothing to change.' }
        : step === 1
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: STILL,
                  revision: BROKEN_REV,
                }),
              ],
            }
          : step === 2
            ? { content: 'Changed it.' }
            : step === 3
              ? {
                  toolCalls: [
                    call('workspace_write', {
                      path: 'src/add.mjs',
                      content: FIXED,
                      revision: fileRevision(STILL),
                    }),
                  ],
                }
              : { content: 'Fixed it now.' };
    const r = await run(await codingTask(id, 'With repair'), ids.hosted ?? '', {
      repositoryChangeRequired: true,
      testRepair: true,
    });
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(modelCalls.n).toBe(5);
    expect((await missingOf(r.id)).map((m) => m.payload.correction)).toEqual(['offered']);
    expect((await eventsOf(r.id)).filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(
      1,
    );
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]?.draft).toBe(false);
  }, 300_000);

  it('an older private worker never gets the work: the run ends at start, nothing is dispatched', async () => {
    const { id, s } = await repository('change-older');
    script = () => ({ content: 'Nothing.' });
    const r = await run(await codingTask(id, 'Older pool'), ids.older ?? '');
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(
      /repository_change_unavailable: this run must change its repository, and no worker of its private pool that can check a publication for a net change \(aicos-private-worker\/1\.4\.0 or later\) is online; nothing was started/,
    );
    expect(modelCalls.n).toBe(0);
    expect(await q('SELECT 1 FROM pool_jobs WHERE run_id = $1', [r.id])).toEqual([]);
    await nothingWritten(s, r.id);
    // Without the option the same worker runs it (the gate is the option's).
    const r2 = await run(await codingTask(id, 'Older pool, no option'), ids.older ?? '', {});
    expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
  }, 240_000);

  it('the lease passes a publish job that must be judged over for an older or unrecognized worker', async () => {
    const pid = (
      await q<{ id: string }>(
        `SELECT id FROM worker_pools WHERE name = 'Older' AND tenant_id = $1`,
        [tenant],
      )
    )[0]?.id;
    const t = await codingTask(null, 'Change lease');
    const queued = AgentRun.parse(
      (await idleAlice.post(`/v1/tasks/${t}/runs`, { agentId: ids.older }, h).expect(202)).body,
    );
    const [job] = await q<{ id: string; needs: string[] }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 5, 'publish', $5) RETURNING id, needs`,
      [tenant, p.company, pid, queued.id, JSON.stringify({ requireChange: true, paths: ['a'] })],
    );
    expect(job?.needs).toEqual(['require_change']);
    const lease = (version: string) =>
      api.anon
        .post('/v1/worker-pools/jobs/lease', { version, waitSeconds: 0 })
        .set('Authorization', `Bearer ${tokens.Older}`);
    for (const v of [
      'aicos-private-worker/1.3.0',
      'test-pool/1',
      'aicos-private-worker/1.4.0-rc.1',
    ])
      expect((await lease(v)).status).toBe(204);
    const [row] = await q<{ status: string; attempts: number }>(
      'SELECT status, attempts FROM pool_jobs WHERE id = $1',
      [job?.id],
    );
    expect(row).toMatchObject({ status: 'queued', attempts: 0 });
    const got = await lease(PRIVATE_WORKER_VERSION);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ jobId: job?.id, kind: 'publish', attempt: 1 });
    await q(
      `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL, finished_at = now() WHERE id = $1`,
      [job?.id],
    );
  }, 60_000);
});

describe.skipIf(!dockerUp)('the run finder (ADR-0184)', () => {
  it('Stopped because "Required repository change missing" finds exactly the runs that ended so', async () => {
    const found: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (
        await alice
          .get(
            `/v1/tenants/${tenant}/run-search?${new URLSearchParams({
              cause: 'repositoryChangeMissing',
              limit: '5',
              ...(cursor ? { cursor } : {}),
            })}`,
          )
          .expect(200)
      ).body as {
        items: {
          id: string;
          run?: { stoppedBecause?: { publication?: { decided: { seq: number } } } };
        }[];
        nextCursor: string | null;
      };
      for (const i of page.items) {
        found.push(i.id);
        const last = (await missingOf(i.id)).at(-1);
        expect(i.run?.stoppedBecause?.publication?.decided.seq).toBe(last?.seq);
      }
      cursor = page.nextCursor;
    } while (cursor);
    // Corrected successes, the cancellation and runs without the option are not among them.
    expect(failedEmpty.length).toBeGreaterThanOrEqual(7);
    expect([...found].sort()).toEqual([...failedEmpty].sort());
    const withheld = (
      await alice.get(`/v1/tenants/${tenant}/run-search?cause=publicationWithheld`).expect(200)
    ).body as { items: unknown[] };
    expect(withheld.items).toEqual([]);
  }, 60_000);
});

describe.skipIf(!dockerUp)('workflow replay (ADR-0179)', () => {
  for (const name of [
    'agent-run-pre-test-repair',
    'agent-run-pool-pre-test-repair',
    'agent-run-hosted-pre-window',
    'agent-run-pre-read-cycle',
    'agent-run-pool-pre-read-cycle',
  ])
    it(`${name}: a run recorded before the change replays unchanged`, async () => {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      await Worker.runReplayHistory({ workflowsPath }, history, name);
    }, 60_000);

  it('the histories recorded here (corrections, failures, cancellation, text-only) replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded','cancelled') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(10);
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
  }, 180_000);
});
