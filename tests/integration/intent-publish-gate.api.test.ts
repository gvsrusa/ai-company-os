import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  Project,
  RunIntent,
  TaskDetail,
  WorkerPoolIssued,
  WorkQueuePage,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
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
 * ADR-0174 with real PostgreSQL, Keycloak tokens and Temporal (and, for the failing final report,
 * the REAL Docker sandbox and git fixtures behind a GitHub API stand-in):
 *
 * 1. "Publish only if green" is an immutable term of a run intent, given on the task page or on
 *    a plan row, and carried into the run when the last blocker clears (direct authorization,
 *    immediate and deferred plan launch). Repository, tools and private-worker capability are
 *    checked at authorization and again at execution; a pool that lost support fails the intent
 *    before any run or dispatch, and the clearance stands. Two racing clearances start one gated
 *    run; a legacy intent stays ungated; one ineligible plan row leaves its siblings launchable.
 * 2. An authorization that expired while its blocker is open appears in My Work, derived from the
 *    records (no scheduler, no mutation), with the failed-handoff routing. A renewal names the
 *    exact intent it replaces; races with a replacement, a cancellation and the final clearance
 *    end with one current authorization or one definitive clearance outcome.
 *
 * Runs started through `idle` are dispatched to a queue no worker serves: they stay queued.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustDave: ApiClient;
let rustIdle: Awaited<ReturnType<typeof startNative>>;
let rustIdleAlice: ApiClient;
let idle: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member: may start runs
let carol: ApiClient; // auditor: may not
let bob: ApiClient; // owner of another tenant
let idleAlice: ApiClient;
let idleDave: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const taskQueue = `intent-gate-${randomUUID()}`;
const idleQueue = `intent-gate-idle-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'nothing' });
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script((messages as { role: string }[]).filter((m) => m.role === 'assistant').length),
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
            const fn = svc[prop as string];
            if (!fn) throw new Error(`no stand-in for ${String(prop)}`);
            return fn(owner, name, ...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const later = (ms = 86_400_000) => new Date(Date.now() + ms).toISOString();
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const version = async (id: string) => (await detail(id)).task.version;
const runsOf = (taskId: string) =>
  q<{ id: string; publish_only_if_green: boolean; initiated_by: string }>(
    'SELECT id, publish_only_if_green, initiated_by FROM agent_runs WHERE task_id = $1',
    [taskId],
  );
const intentsOf = (taskId: string) =>
  q<{
    id: string;
    state: string;
    run_id: string | null;
    failure_code: string | null;
    failure_reason: string | null;
    publish_only_if_green: boolean;
    created_by: string;
    agent_id: string;
  }>(
    `SELECT id, state, run_id, failure_code, failure_reason, publish_only_if_green, created_by, agent_id
       FROM task_run_intents WHERE task_id = $1 ORDER BY created_at, id`,
    [taskId],
  );
const queued = async (runId: string) =>
  (
    await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'RUN_QUEUED'`,
      [runId],
    )
  )[0]?.payload;
const queue = async (who: ApiClient, t = tenant, kind = 'authorization_expired') =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=${kind}&limit=100`)
        .expect(200)
    ).body,
  ).items;

const BROKEN = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'test/add.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/add.mjs';",
    "test('adds', () => assert.equal(add(2, 3), 5));",
    '',
  ].join('\n'),
};
const STILL_BROKEN = 'export const add = (a, b) => a * b;\n';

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

/** A proposed task of the commerce project (with a repository when given). */
async function task(title: string, repositoryId: string | null = null) {
  return (
    await alice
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
      .expect(201)
  ).body.id as string;
}
/** `taskId` waits for a fresh open task; returns that task's id. */
async function blockOn(taskId: string, title = `Prerequisite of ${taskId.slice(0, 8)}`) {
  const d = await task(title);
  await alice
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: d, reason: 'needs it' }, h)
    .expect(201);
  return d;
}
const removeEdge = (who: ApiClient, taskId: string, on: string) =>
  who.delete(`/v1/tasks/${taskId}/dependencies/${on}`, h);
const authorize = async (
  who: ApiClient,
  taskId: string,
  body: Record<string, unknown>,
  status = 200,
) =>
  who
    .put(
      `/v1/tasks/${taskId}/run-intent`,
      { agentId: ids.hosted, expiresAt: later(), ...body },
      ifm(await version(taskId)),
    )
    .expect(status);

async function pool(name: string, version: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  tokens[name] = issued.token ?? '';
  await heartbeat(name, version);
  return issued.id;
}
const heartbeat = (name: string, version: string) =>
  api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${tokens[name]}`)
    .expect(200);

beforeAll(async () => {
  db = await createTestDatabase();
  rustIdle = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: idleQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustIdleAlice = client(rustIdle.publicUrl, 'alice@alpha.test');
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustDave = client(native.publicUrl, 'dave@alpha.test');
  api = await startRustApi(db, { taskQueue });
  idle = await startRustApi(db, { taskQueue: idleQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  idleAlice = await idle.as('alice@alpha.test');
  idleDave = await idle.as('dave@alpha.test');
  tenant = await createTenant(alice, 'intent-gate-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.bobTenant = await createTenant(bob, 'intent-gate-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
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
  const ref = `env:${tenantSecretPrefix(tenant)}INTENT_GATE_GH_TOKEN`;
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
  ids.reader = await agent('reader', null, ['task_details']);
  ids.planner = await agent('planner', null, ['task_details']);
  ids.pool = await pool('Gate pool', PRIVATE_WORKER_VERSION);
  ids.pooled = await agent('pool-engineer', ids.pool);
  ids.olderPool = await pool('Older pool', 'aicos-private-worker/1.1.0');
  ids.older = await agent('older-pool-engineer', ids.olderPool);
  ids.repo = (await repository('intent-gate')).id;
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await stopNative(native?.child);
  await stopNative(rustIdle?.child);
  await api?.close();
  await idle?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('publish only if green through authorizations (ADR-0174)', () => {
  it('direct authorization: an immutable term carried into the run; refused without a repository, tools or a capable pool; 403/404/400/412', async () => {
    const w = await task('Gated by authorization', ids.repo);
    const b = await blockOn(w);
    const v = await version(w);
    const body = { agentId: ids.hosted, expiresAt: later(), publishOnlyIfGreen: true };
    await carol.put(`/v1/tasks/${w}/run-intent`, body, ifm(v)).expect(403);
    await bob.put(`/v1/tasks/${w}/run-intent`, body, { ...bh, 'If-Match': `"${v}"` }).expect(404);
    await alice
      .put(`/v1/tasks/${w}/run-intent`, { ...body, publishOnlyIfGreen: 'yes' }, ifm(v))
      .expect(400);
    await alice.put(`/v1/tasks/${w}/run-intent`, body, ifm(v + 7)).expect(412);
    // No workspace tools, no repository, or a pool whose workers cannot withhold: refused.
    const r1 = await authorize(alice, w, { agentId: ids.reader, publishOnlyIfGreen: true }, 409);
    expect(r1.body.code).toBe('publish_gate_unavailable');
    const noRepo = await task('No repository');
    await blockOn(noRepo);
    const r2 = await authorize(alice, noRepo, { publishOnlyIfGreen: true }, 409);
    expect(r2.body.code).toBe('publish_gate_unavailable');
    const r3 = await authorize(
      client(native.publicUrl, 'alice@alpha.test'),
      w,
      { agentId: ids.older, publishOnlyIfGreen: true },
      409,
    );
    expect(r3.body.code).toBe('publish_gate_unavailable');
    expect(r3.body.detail).toContain('aicos-private-worker/1.2.0 or later');
    expect(await intentsOf(w)).toEqual([]);

    const intent = RunIntent.parse(
      (await authorize(rustDave, w, { publishOnlyIfGreen: true, replacesIntentId: null })).body,
    );
    expect(intent.publishOnlyIfGreen).toBe(true);
    expect((await detail(w)).runIntent?.publishOnlyIfGreen).toBe(true);
    const [audit] = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE action = 'task.run_intent.authorized' AND resource_id = $1`,
      [w],
    );
    expect(audit?.event_metadata).toMatchObject({ publishOnlyIfGreen: true });
    // Never changed after authorization: no UPDATE grant, and the guard lists it among the terms.
    await db.su.query('BEGIN');
    try {
      await db.su.query('SET LOCAL ROLE app_runtime');
      await expect(
        db.su.query('UPDATE task_run_intents SET publish_only_if_green = false WHERE id = $1', [
          intent.id,
        ]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await db.su.query('ROLLBACK');
    }
    await expect(
      q('UPDATE task_run_intents SET publish_only_if_green = false WHERE id = $1', [intent.id]),
    ).rejects.toThrow(/keeps its scope and terms/);

    // The last blocker clears: exactly one run, pinned to the choice, on dave's authority.
    await removeEdge(rustIdleAlice, w, b).expect(204);
    const runs = await runsOf(w);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ publish_only_if_green: true, initiated_by: ids.dave });
    const runId = runs[0]?.id ?? '';
    expect(await queued(runId)).toMatchObject({
      publishOnlyIfGreen: true,
      runIntentId: intent.id,
    });
    expect((await intentsOf(w))[0]).toMatchObject({ state: 'consumed', run_id: runId });
    const run = AgentRun.parse((await alice.get(`/v1/agent-runs/${runId}`, h).expect(200)).body);
    expect(run.publishOnlyIfGreen).toBe(true);
  }, 120_000);

  it('a legacy (ungated) intent starts an ungated run', async () => {
    const w = await task('Legacy authorization', ids.repo);
    const b = await blockOn(w);
    // An authorization without the field, as every intent recorded before 0157.
    const intent = RunIntent.parse((await authorize(alice, w, {})).body);
    expect(intent.publishOnlyIfGreen).toBe(false);
    await removeEdge(rustIdleAlice, w, b).expect(204);
    const [run] = await runsOf(w);
    expect(run?.publish_only_if_green).toBe(false);
    expect(await queued(run?.id ?? '')).not.toHaveProperty('publishOnlyIfGreen');
  }, 60_000);

  it('two racing dependency clearances start exactly one gated run', async () => {
    const w = await task('Two blockers', ids.repo);
    const b1 = await blockOn(w, 'First prerequisite');
    const b2 = await blockOn(w, 'Second prerequisite');
    const intent = RunIntent.parse(
      (await authorize(rustDave, w, { publishOnlyIfGreen: true })).body,
    );
    const [r1, r2] = await Promise.all([
      removeEdge(rustIdleAlice, w, b1),
      removeEdge(idleDave, w, b2),
    ]);
    expect([r1.status, r2.status]).toEqual([204, 204]);
    const runs = await runsOf(w);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.publish_only_if_green).toBe(true);
    expect(await q('SELECT 1 FROM run_dispatches WHERE task_id = $1', [w])).toHaveLength(1);
    expect(await intentsOf(w)).toEqual([
      expect.objectContaining({ id: intent.id, state: 'consumed', run_id: runs[0]?.id }),
    ]);
  }, 60_000);

  it('a pool that lost the feature while the task waited fails the intent before dispatch; the clearance stands', async () => {
    const w = await task('Pool lost the gate', ids.repo);
    const b = await blockOn(w);
    const intent = RunIntent.parse(
      (await authorize(alice, w, { agentId: ids.pooled, publishOnlyIfGreen: true })).body,
    );
    // The pool's capable worker goes away; only an older release is seen now.
    await q(
      `UPDATE worker_pool_versions SET last_seen_at = now() - interval '1 day' WHERE pool_id = $1`,
      [ids.pool],
    );
    await heartbeat('Gate pool', 'aicos-private-worker/1.1.0');
    try {
      await removeEdge(rustIdleAlice, w, b).expect(204);
      // The clearance committed; nothing started, nothing was handed to any worker.
      expect(await q('SELECT 1 FROM task_dependencies WHERE task_id = $1', [w])).toEqual([]);
      expect(await runsOf(w)).toEqual([]);
      expect(await q('SELECT 1 FROM run_dispatches WHERE task_id = $1', [w])).toEqual([]);
      expect(await q('SELECT 1 FROM pool_jobs WHERE pool_id = $1', [ids.pool])).toEqual([]);
      const [i] = await intentsOf(w);
      expect(i).toMatchObject({
        id: intent.id,
        state: 'failed',
        failure_code: 'publish_gate_unavailable',
        run_id: null,
      });
      expect(i?.failure_reason).toContain('aicos-private-worker/1.1.0');
      expect((await detail(w)).runIntent?.failureCode).toBe('publish_gate_unavailable');
      // The failed authorization is a failed handoff for its author.
      const handoff = (await queue(alice, tenant, 'failed_handoff')).find((x) => x.record.id === w);
      expect(handoff?.detail).toContain('Publishing only if the final tests pass');
    } finally {
      await heartbeat('Gate pool', PRIVATE_WORKER_VERSION);
    }
  }, 60_000);

  it('plan launch: immediate and deferred rows carry the choice; an ineligible row leaves its siblings launchable', async () => {
    const objective = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship gated work' }, h)
          .expect(201)
      ).body,
    );
    const commerce = Project.parse(
      (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
    );
    await alice
      .patch(
        `/v1/projects/${p.commerceProject}`,
        { objectiveId: objective.id },
        ifm(commerce.version),
      )
      .expect(200);
    const PLAN = JSON.stringify({
      tasks: [
        { key: 'schema', title: 'Design the order schema' },
        { key: 'docs', title: 'Write the API guide' },
        { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
      ],
    });
    script = () => ({ content: PLAN, promptTokens: 10, completionTokens: 10 });
    const draft = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: ids.planner },
            h,
          )
          .expect(201)
      ).body,
    );
    let d = draft;
    const until = Date.now() + 60_000;
    while (d.status === 'draft' || d.status === 'generating') {
      if (Date.now() > until) throw new Error(`draft still ${d.status}`);
      await new Promise((res) => setTimeout(res, 250));
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draft.id}`, h).expect(200)).body);
    }
    await alice.post(`/v1/plan-drafts/${draft.id}/apply`, {}, ifm(d.version)).expect(200);
    const view = PlanDraftLaunchView.parse(
      (await alice.get(`/v1/plan-drafts/${draft.id}/launch`, h).expect(200)).body,
    );
    const t = Object.fromEntries(view.tasks.map((x) => [x.key, x]));
    const [schema, docs, apiTask] = [t.schema, t.docs, t.api];
    if (!schema || !docs || !apiTask) throw new Error('plan tasks missing');
    const res = PlanDraftLaunchResult.parse(
      (
        await idleAlice
          .post(
            `/v1/plan-drafts/${draft.id}/launch`,
            {
              items: [
                {
                  taskId: schema.taskId,
                  agentId: ids.hosted,
                  repositoryId: ids.repo,
                  publishOnlyIfGreen: true,
                  expectedVersion: schema.version,
                },
                // No repository: this row alone is refused.
                {
                  taskId: docs.taskId,
                  agentId: ids.hosted,
                  publishOnlyIfGreen: true,
                  expectedVersion: docs.version,
                },
                {
                  taskId: apiTask.taskId,
                  agentId: ids.hosted,
                  repositoryId: ids.repo,
                  publishOnlyIfGreen: true,
                  expectedVersion: apiTask.version,
                },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[schema.taskId]).toMatchObject({ outcome: 'started', publishOnlyIfGreen: true });
    expect(by[docs.taskId]).toMatchObject({ outcome: 'refused' });
    expect(by[docs.taskId]?.reasons[0]?.code).toBe('publish_gate_unavailable');
    expect(by[apiTask.taskId]).toMatchObject({ outcome: 'authorized', publishOnlyIfGreen: true });
    expect((await runsOf(schema.taskId))[0]?.publish_only_if_green).toBe(true);
    expect(await runsOf(docs.taskId)).toEqual([]);
    expect(await intentsOf(docs.taskId)).toEqual([]);
    expect((await intentsOf(apiTask.taskId))[0]).toMatchObject({
      state: 'active',
      publish_only_if_green: true,
    });
    const after = PlanDraftLaunchView.parse(
      (await alice.get(`/v1/plan-drafts/${draft.id}/launch`, h).expect(200)).body,
    );
    const launched = Object.fromEntries(after.tasks.map((x) => [x.key, x.launch]));
    expect(launched.schema).toMatchObject({ outcome: 'started', publishOnlyIfGreen: true });
    expect(launched.api).toMatchObject({ outcome: 'authorized', publishOnlyIfGreen: true });
    expect(launched.docs).toBeNull();
    // The refused sibling stays launchable without the option.
    const again = PlanDraftLaunchResult.parse(
      (
        await idleAlice
          .post(
            `/v1/plan-drafts/${draft.id}/launch`,
            {
              items: [
                {
                  taskId: docs.taskId,
                  agentId: ids.reader,
                  expectedVersion: await version(docs.taskId),
                },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(again.items[0]).toMatchObject({ outcome: 'started', publishOnlyIfGreen: false });
    // The deferred row: its blocker clears and the run it starts is gated.
    await removeEdge(rustIdleAlice, apiTask.taskId, schema.taskId).expect(204);
    const [deferred] = await runsOf(apiTask.taskId);
    expect(deferred?.publish_only_if_green).toBe(true);
    expect(await queued(deferred?.id ?? '')).toMatchObject({ publishOnlyIfGreen: true });
  }, 120_000);

  it.skipIf(!dockerUp)(
    'a deferred gated run whose final tests fail writes no branch and no pull request',
    async () => {
      const { id, s } = await repository('intent-gate-fail');
      const w = await task('Deferred and failing', id);
      const b = await blockOn(w);
      await authorize(alice, w, { publishOnlyIfGreen: true });
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: STILL_BROKEN,
                  revision: fileRevision(BROKEN['src/add.mjs']),
                }),
              ],
            }
          : { content: 'Done.' };
      await removeEdge(client(native.publicUrl, 'alice@alpha.test'), w, b).expect(204);
      const [started] = await runsOf(w);
      if (!started) throw new Error('no run started');
      const r = AgentRun.parse(
        await waitForRun(
          alice,
          tenant,
          started.id,
          (x) => x.state !== 'queued' && x.state !== 'running',
          240_000,
        ),
      );
      expect(r.publishOnlyIfGreen).toBe(true);
      expect(r.state, r.failureReason ?? '').toBe('failed');
      expect(r.failureReason).toMatch(/^publication_withheld: /);
      const ev = await q<{ type: string }>('SELECT type FROM run_events WHERE run_id = $1', [r.id]);
      expect(ev.filter((e) => e.type === 'PUBLICATION_WITHHELD')).toHaveLength(1);
      expect(ev.filter((e) => e.type === 'PR_OPENED')).toHaveLength(0);
      expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [r.id])).toEqual([]);
      // The real repository: no run branch, no commit, no pull request.
      expect(s.pulls).toHaveLength(0);
      expect(s.commits).toHaveLength(0);
      expect(
        spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/aicos/run-${r.id}`], {
          cwd: s.dir,
        }).status,
      ).not.toBe(0);
      expect(git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/')).toBe(
        'refs/heads/main',
      );
    },
    300_000,
  );
});

describe('expired authorizations in My Work (ADR-0174)', () => {
  const e: Record<string, { task: string; blocker: string; intent: string }> = {};

  beforeAll(async () => {
    // Real expiries: each authorized for just over the minimum, then the clock passes it.
    for (const k of ['shown', 'replace', 'cancel', 'clear', 'routed']) {
      const t = await task(`Expiring ${k}`, ids.repo);
      const b = await blockOn(t, `Open prerequisite for ${k}`);
      const i = RunIntent.parse(
        (
          await authorize(rustDave, t, {
            expiresAt: later(61_500),
            publishOnlyIfGreen: k === 'shown',
          })
        ).body,
      );
      e[k] = { task: t, blocker: b, intent: i.id };
    }
    const until = Date.now() + 90_000;
    while (
      (
        await q(`SELECT 1 FROM task_run_intents WHERE id = $1 AND expires_at > now()`, [
          e.clear?.intent,
        ])
      ).length
    ) {
      if (Date.now() > until) throw new Error('the authorizations did not expire');
      await new Promise((res) => setTimeout(res, 1000));
    }
  }, 150_000);

  it('appears for its author while its blocker is open, derived from the records; nothing is changed by reading', async () => {
    const x = e.shown;
    if (!x) throw new Error('setup');
    const before = {
      task: await q('SELECT version, state FROM tasks WHERE id = $1', [x.task]),
      intent: await intentsOf(x.task),
      audit: (await q('SELECT 1 FROM audit_events')).length,
    };
    const mine = (await queue(dave)).find((i) => i.record.id === x.task);
    expect(mine).toMatchObject({
      kind: 'authorization_expired',
      actor: { type: 'you' },
      runId: null,
      link: { resource: 'task', id: x.task, anchor: 'handoff' },
      authorization: {
        intentId: x.intent,
        agentId: ids.hosted,
        agentName: 'hosted-engineer',
        authorizedBy: ids.dave,
        blocker: { taskId: x.blocker, title: 'Open prerequisite for shown' },
        openBlockers: 1,
      },
    });
    expect(mine?.detail).toMatch(
      /^The run you authorized for hosted-engineer expired while the task still waits for "Open prerequisite for shown", so it will not start/,
    );
    expect(mine?.waitingSince).toBe(mine?.authorization?.expiredAt);
    // Also in the unfiltered list (its own slot beside the task's other items).
    const all = WorkQueuePage.parse(
      (
        await dave
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?limit=100`)
          .expect(200)
      ).body,
    ).items;
    expect(all.some((i) => i.kind === 'authorization_expired' && i.record.id === x.task)).toBe(
      true,
    );
    // Routed like a failed handoff: the author holds run.start, so nobody else is asked.
    expect((await queue(alice)).some((i) => i.record.id === x.task)).toBe(false);
    // A reader without start authority, and another tenant, see nothing actionable.
    expect(await queue(carol)).toEqual([]);
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?kind=authorization_expired`)
      .expect(404);
    expect(await queue(bob, ids.bobTenant)).toEqual([]);
    // Reading changed nothing: the task, the intent and the audit trail are as they were.
    expect(await q('SELECT version, state FROM tasks WHERE id = $1', [x.task])).toEqual(
      before.task,
    );
    expect(await intentsOf(x.task)).toEqual(before.intent);
    expect((await q('SELECT 1 FROM audit_events')).length).toBe(before.audit);
    expect((await detail(x.task)).runIntent).toMatchObject({
      status: 'expired',
      publishOnlyIfGreen: true,
    });
  });

  it('falls to anyone who may start runs once its author no longer can', async () => {
    const x = e.routed;
    if (!x) throw new Error('setup');
    await q(`UPDATE memberships SET role = 'auditor' WHERE user_id = $1 AND tenant_id = $2`, [
      ids.dave,
      tenant,
    ]);
    try {
      const item = (await queue(alice)).find((i) => i.record.id === x.task);
      expect(item).toMatchObject({ actor: { type: 'role', role: 'member' } });
      expect(item?.detail).toContain('the person who authorized it can no longer start runs');
    } finally {
      await q(`UPDATE memberships SET role = 'member' WHERE user_id = $1 AND tenant_id = $2`, [
        ids.dave,
        tenant,
      ]);
    }
  });

  it('a run bound to the intent (being dispatched) is not an item', async () => {
    const t = await task('Bound authorization', ids.repo);
    const v = await version(t);
    await alice
      .post(`/v1/tasks/${t}/transitions`, { to: 'ready', reason: 'go' }, ifm(v))
      .expect(200);
    const run = AgentRun.parse(
      (await idleAlice.post(`/v1/tasks/${t}/runs`, { agentId: ids.hosted }, h).expect(202)).body,
    );
    // The in-flight state a clearance leaves until its dispatch settles: active, bound, expired.
    const blocker = await task('Open for the bound one');
    await q(
      `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
       VALUES ($1, $2, $3, $4, 'in flight')`,
      [tenant, p.company, t, blocker],
    );
    await q(
      `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at,
                                     created_by, created_at, run_id)
       VALUES ($1, $2, $3, $4, $5, now() - interval '1 hour', $6, now() - interval '2 hours', $7)`,
      [tenant, p.company, t, ids.hosted, v, ids.dave, run.id],
    );
    expect((await queue(dave)).some((i) => i.record.id === t)).toBe(false);
    expect((await queue(alice)).some((i) => i.record.id === t)).toBe(false);
  });

  it('renewal names the intent it replaces: a teammate’s replacement wins, the stale tab is refused', async () => {
    const x = e.replace;
    if (!x) throw new Error('setup');
    // A renewal needs a new expiry and start authority.
    await authorize(
      rustDave,
      x.task,
      { replacesIntentId: x.intent, expiresAt: later(-60_000) },
      400,
    );
    await authorize(carol, x.task, { replacesIntentId: x.intent }, 403);
    // Two tabs renew the same expired authorization at once with different terms.
    const v = await version(x.task);
    const [a, b] = await Promise.all([
      rustDave.put(
        `/v1/tasks/${x.task}/run-intent`,
        { agentId: ids.hosted, expiresAt: later(), replacesIntentId: x.intent },
        ifm(v),
      ),
      alice.put(
        `/v1/tasks/${x.task}/run-intent`,
        {
          agentId: ids.hosted,
          expiresAt: later(),
          replacesIntentId: x.intent,
          publishOnlyIfGreen: true,
        },
        ifm(v),
      ),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 412]);
    const winner =
      a.status === 200 ? { who: ids.dave, gate: false } : { who: ids.alice, gate: true };
    const loser = a.status === 200 ? b : a;
    expect(loser.body.code).toBe('precondition_failed');
    const rows = await intentsOf(x.task);
    expect(rows.filter((r) => r.state === 'active')).toEqual([
      expect.objectContaining({ created_by: winner.who, publish_only_if_green: winner.gate }),
    ]);
    expect(rows.find((r) => r.id === x.intent)?.state).toBe('cancelled');
    // The stale tab tries again with what it saw: refused, the teammate's choice stands.
    await authorize(
      dave,
      x.task,
      { replacesIntentId: x.intent, publishOnlyIfGreen: !winner.gate },
      412,
    );
    expect((await intentsOf(x.task)).filter((r) => r.state === 'active')).toEqual([
      expect.objectContaining({ created_by: winner.who, publish_only_if_green: winner.gate }),
    ]);
    const [cancelled] = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE action = 'task.run_intent.cancelled' AND resource_id = $1`,
      [x.task],
    );
    expect(cancelled?.event_metadata).toMatchObject({
      intentId: x.intent,
      replaced: true,
      expired: true,
    });
    // Renewed: no longer an item.
    expect((await queue(dave)).some((i) => i.record.id === x.task)).toBe(false);
    expect((await queue(alice)).some((i) => i.record.id === x.task)).toBe(false);
  });

  it('renewal racing a cancellation: one of them decides, never both', async () => {
    const x = e.cancel;
    if (!x) throw new Error('setup');
    const v = await version(x.task);
    const [renew, cancel] = await Promise.all([
      rustDave.put(
        `/v1/tasks/${x.task}/run-intent`,
        { agentId: ids.hosted, expiresAt: later(), replacesIntentId: x.intent },
        ifm(v),
      ),
      alice.delete(`/v1/tasks/${x.task}/run-intent`, h),
    ]);
    const active = (await intentsOf(x.task)).filter((r) => r.state === 'active');
    if (renew.status === 200) {
      expect(cancel.status).toBe(404);
      expect(active).toHaveLength(1);
    } else {
      expect([renew.status, cancel.status]).toEqual([412, 200]);
      expect(active).toEqual([]);
    }
    expect((await intentsOf(x.task)).find((r) => r.id === x.intent)?.state).toBe('cancelled');
  });

  it('renewal racing the final clearance: one current authorization or one definitive outcome, never a duplicate run', async () => {
    const x = e.clear;
    if (!x) throw new Error('setup');
    const v = await version(x.task);
    const [renew, clear] = await Promise.all([
      idleDave.put(
        `/v1/tasks/${x.task}/run-intent`,
        { agentId: ids.hosted, expiresAt: later(), replacesIntentId: x.intent },
        ifm(v),
      ),
      removeEdge(rustIdleAlice, x.task, x.blocker),
    ]);
    expect(clear.status).toBe(204);
    const runs = await runsOf(x.task);
    const rows = await intentsOf(x.task);
    expect(rows.filter((r) => r.state === 'active')).toEqual([]);
    if (renew.status === 200) {
      // Renewed first: the clearance started the renewed authorization's one run.
      expect(runs).toHaveLength(1);
      expect(rows.find((r) => r.id === x.intent)?.state).toBe('cancelled');
      expect(rows.find((r) => r.id !== x.intent)).toMatchObject({
        state: 'consumed',
        run_id: runs[0]?.id,
      });
    } else {
      // Cleared first: the expired authorization failed for good; the renewal changed nothing.
      expect([409, 412]).toContain(renew.status);
      expect(runs).toEqual([]);
      expect(rows).toEqual([
        expect.objectContaining({ id: x.intent, state: 'failed', failure_code: 'expired' }),
      ]);
    }
    expect((await queue(dave)).some((i) => i.record.id === x.task)).toBe(false);
  });

  it('a renewal that names an intent of another task, or none while one is pending, is refused', async () => {
    const x = e.shown;
    const y = e.routed;
    if (!x || !y) throw new Error('setup');
    await authorize(rustDave, x.task, { replacesIntentId: y.intent }, 412);
    await authorize(rustDave, x.task, { replacesIntentId: null }, 412);
    expect((await intentsOf(x.task)).map((r) => [r.id, r.state])).toEqual([[x.intent, 'active']]);
    // Renewed with the intent shown: the item goes away.
    const renewed = RunIntent.parse(
      (await authorize(rustDave, x.task, { replacesIntentId: x.intent, publishOnlyIfGreen: true }))
        .body,
    );
    expect(renewed.publishOnlyIfGreen).toBe(true);
    expect(renewed.status).toBe('active');
    expect((await queue(dave)).some((i) => i.record.id === x.task)).toBe(false);
  });
});
