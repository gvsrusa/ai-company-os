import { githubRepositoryTransport } from '../support/github-transport.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  BaselineCheck,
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
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import {
  BASELINE_START_FIELDS,
  baselineStartBody,
  intentTermFields,
  runIntentRequest,
} from '../../apps/web/src/app/run-terms.js';

/**
 * ADR-0185: "Repository change required" (ADR-0179) is offered, kept and shown on every start
 * path, with real PostgreSQL, Keycloak tokens and Temporal (and, for the tested baseline, the REAL
 * Docker sandbox on REAL git fixtures behind a GitHub API stand-in). The web forms' own field
 * builders and body builders (run-terms) produce every request, so the tests submit exactly what
 * the pages render.
 *
 * - Authorization: a required-change intent created through the API, expired, renewed through
 *   the rendered form unchanged, keeps the requirement (and its other terms); clearing its
 *   dependency starts a run that still requires a change. A replacement that omits the field
 *   keeps it; an explicit false (an unticked box on a form that offered it) removes it; a new
 *   authorization defaults to false. Stale replacements and task versions, other tenants and
 *   auditors change nothing.
 * - Revalidation when the run actually starts: a lost write grant fails the intent before any
 *   run; a private pool without the capability ends the run at start, nothing dispatched.
 * - Tested baseline: the form's box pins the requirement with the tested commit; a moved head
 *   starts nothing.
 * - Plan launch: one immediate coding row, one deferred coding row and one text-only row; the
 *   refused row leaves no run or intent, its siblings carry the choice to their runs.
 *
 * Runs started through `idle` are dispatched to a queue no worker serves: they stay queued.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let rustIdle: Awaited<ReturnType<typeof startNative>>;
let rustIdleAlice: ApiClient;
let idle: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let idleAlice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const taskQueue = `change-paths-${randomUUID()}`;
const idleQueue = `change-paths-idle-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'nothing' });
const modelCalls = { n: 0 };
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    return script((messages as { role: string }[]).filter((m) => m.role === 'assistant').length);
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
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const later = (ms = 86_400_000) => new Date(Date.now() + ms).toISOString();
const id = (k: string) => {
  const v = ids[k];
  if (!v) throw new Error(`setup: no ${k}`);
  return v;
};
const detail = async (taskId: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
const version = async (taskId: string) => (await detail(taskId)).task.version;
const runsOf = (taskId: string) =>
  q<{ id: string; repository_change_required: boolean; baseline_sha: string | null }>(
    'SELECT id, repository_change_required, baseline_sha FROM agent_runs WHERE task_id = $1',
    [taskId],
  );
const intentsOf = (taskId: string) =>
  q<{
    id: string;
    state: string;
    run_id: string | null;
    failure_code: string | null;
    failure_reason: string | null;
    repository_change_required: boolean;
    test_repair: boolean;
  }>(
    `SELECT id, state, run_id, failure_code, failure_reason, repository_change_required, test_repair
       FROM task_run_intents WHERE task_id = $1 ORDER BY created_at, id`,
    [taskId],
  );
const queuedPayload = async (runId: string) =>
  (
    await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'RUN_QUEUED'`,
      [runId],
    )
  )[0]?.payload;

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

async function repository(name: string) {
  const repo = (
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
    [repo, connection],
  );
  const s = repoStandIn('acme', name, PASSING);
  standIns.set(`acme/${name}`, s);
  return { id: repo, s };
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
  ).body as { id: string; version: number };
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
async function blockOn(taskId: string) {
  const d = await task(`Prerequisite of ${taskId.slice(0, 8)}`);
  await alice
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: d, reason: 'needs it' }, h)
    .expect(201);
  return d;
}
const removeEdge = (who: ApiClient, taskId: string, on: string) =>
  who.delete(`/v1/tasks/${taskId}/dependencies/${on}`, h);

/**
 * The task page's authorization form as rendered for the task's current authorization (Change
 * or Renew: the stored terms ticked as stored), with `edit` applied to the ticked boxes, then the
 * body the server action builds from it (runIntentRequest).
 */
async function renderedIntentForm(
  taskId: string,
  edit: { untick?: string[]; tick?: string[] } = {},
) {
  const d = await detail(taskId);
  const pending =
    d.runIntent?.status === 'active' || d.runIntent?.status === 'expired' ? d.runIntent : null;
  const fd = new FormData();
  fd.set('replacesIntentId', pending?.id ?? '');
  fd.set('agentId', pending?.agentId ?? id('hosted'));
  fd.set('expiresInDays', '3');
  for (const f of intentTermFields(pending, d.task.repositoryId !== null)) {
    if (f.kind === 'hidden') fd.set(f.name, f.value);
    else if (f.kind === 'checkbox') {
      const ticked =
        (f.defaultChecked === true && !edit.untick?.includes(f.name)) ||
        edit.tick?.includes(f.name) === true;
      if (ticked) fd.set(f.name, 'true');
    }
  }
  const req = runIntentRequest(fd, Date.now());
  if ('error' in req) throw new Error(req.error);
  return { body: req.body, version: d.task.version };
}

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

let transport: Awaited<ReturnType<typeof githubRepositoryTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  // Both APIs read the provider head through the same GitHub stand-in.
  rustIdle = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: idleQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustIdleAlice = client(rustIdle.publicUrl, 'alice@alpha.test');
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  transport = await githubRepositoryTransport(repoFor);
  api = await startRustApi(db, { taskQueue, env: transport.env });
  idle = await startRustApi(db, { taskQueue: idleQueue, env: transport.env });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  idleAlice = await idle.as('alice@alpha.test');
  tenant = await createTenant(alice, 'change-paths-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'change-paths-other') };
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
  const ref = `env:${tenantSecretPrefix(tenant)}CHANGE_PATHS_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  await api.restart();
  await idle.restart();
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
  ids.hosted = (await agent('hosted-engineer')).id;
  ids.planner = (await agent('planner', null, ['task_details'])).id;
  // A private pool on a release before "require_change" (1.4.0); no worker serves it.
  ids.olderPool = await pool('Older pool', 'aicos-private-worker/1.3.0');
  ids.older = (await agent('older-pool-engineer', ids.olderPool)).id;
  ids.repo = (await repository('change-paths')).id;
}, 180_000);

afterAll(async () => {
  await transport?.close();
  await worker?.stop();
  await stopNative(native?.child);
  await stopNative(rustIdle?.child);
  await api?.close();
  await idle?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('a run authorized in advance keeps "Repository change required" (ADR-0185)', () => {
  it('created through the API, expired, renewed through the rendered form unchanged: kept with its other terms; the run it starts still requires a change', async () => {
    const w = await task('Renewed required change', id('repo'));
    const b = await blockOn(w);
    const created = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            {
              agentId: id('hosted'),
              expiresAt: later(61_500),
              repositoryChangeRequired: true,
              testRepair: true,
            },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    expect(created).toMatchObject({ repositoryChangeRequired: true, testRepair: true });
    // A real expiry: authorized for just over the minimum, then the clock passes it.
    const until = Date.now() + 90_000;
    while ((await detail(w)).runIntent?.status !== 'expired') {
      if (Date.now() > until) throw new Error('the authorization did not expire');
      await new Promise((res) => setTimeout(res, 1000));
    }
    // The renewal form opens with the stored terms; submitted unchanged (an expiry-only renewal).
    const form = await renderedIntentForm(w);
    expect(form.body).toMatchObject({
      replacesIntentId: created.id,
      repositoryChangeRequired: true,
      testRepair: true,
    });
    const renewed = RunIntent.parse(
      (await rustAlice.put(`/v1/tasks/${w}/run-intent`, form.body, ifm(form.version)).expect(200))
        .body,
    );
    expect(renewed).toMatchObject({
      status: 'active',
      repositoryChangeRequired: true,
      testRepair: true,
      publishOnlyIfGreen: false,
    });
    expect((await intentsOf(w)).map((i) => [i.id, i.state, i.repository_change_required])).toEqual([
      [created.id, 'cancelled', true],
      [renewed.id, 'active', true],
    ]);
    // The dependency clears: the run it starts still requires a change.
    await removeEdge(rustIdleAlice, w, b).expect(204);
    const [run] = await runsOf(w);
    expect(run?.repository_change_required).toBe(true);
    expect(await queuedPayload(run?.id ?? '')).toMatchObject({ repositoryChangeRequired: true });
    expect(
      AgentRun.parse((await alice.get(`/v1/agent-runs/${run?.id}`, h).expect(200)).body),
    ).toMatchObject({ repositoryChangeRequired: true, testRepair: true });
    expect((await intentsOf(w)).at(-1)).toMatchObject({ id: renewed.id, run_id: run?.id });
  }, 180_000);

  it('omitted on a replacement it is kept; an unticked box on the form is an explicit removal; a new authorization defaults to off', async () => {
    const w = await task('Removed required change', id('repo'));
    const b = await blockOn(w);
    const first = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later(), repositoryChangeRequired: true },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    // An API replacement naming the authorization, without the field: kept.
    const kept = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later(), replacesIntentId: first.id },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    expect(kept.repositoryChangeRequired).toBe(true);
    const [audit] = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE action = 'task.run_intent.authorized'
         AND event_metadata->>'intentId' = $1`,
      [kept.id],
    );
    expect(audit?.event_metadata).toMatchObject({
      repositoryChangeRequired: true,
      replacesIntentId: first.id,
    });
    // The Change form, with the box unticked: an explicit false, so the requirement is removed.
    const form = await renderedIntentForm(w, { untick: ['repositoryChangeRequired'] });
    expect(form.body).toMatchObject({ replacesIntentId: kept.id, repositoryChangeRequired: false });
    const removed = RunIntent.parse(
      (await rustAlice.put(`/v1/tasks/${w}/run-intent`, form.body, ifm(form.version)).expect(200))
        .body,
    );
    expect(removed.repositoryChangeRequired).toBe(false);
    // An explicit false is kept on the next omission too (the stored value is now off).
    const still = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later(), replacesIntentId: removed.id },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    expect(still.repositoryChangeRequired).toBe(false);
    // Re-ticked on the form: required again.
    const again = await renderedIntentForm(w, { tick: ['repositoryChangeRequired'] });
    const back = RunIntent.parse(
      (await rustAlice.put(`/v1/tasks/${w}/run-intent`, again.body, ifm(again.version)).expect(200))
        .body,
    );
    expect(back.repositoryChangeRequired).toBe(true);
    // An older client that names no intent replaces it without keeping its terms (default off).
    const legacy = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later() },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    expect(legacy.repositoryChangeRequired).toBe(false);
    // A brand-new authorization (nothing pending): the form omits the field; off by default.
    await alice.delete(`/v1/tasks/${w}/run-intent`, h).expect(200);
    const fresh = await renderedIntentForm(w);
    expect(fresh.body).toMatchObject({ replacesIntentId: null });
    expect(fresh.body).not.toHaveProperty('repositoryChangeRequired');
    const created = RunIntent.parse(
      (await rustAlice.put(`/v1/tasks/${w}/run-intent`, fresh.body, ifm(fresh.version)).expect(200))
        .body,
    );
    expect(created.repositoryChangeRequired).toBe(false);
    // The cleared run carries what the last authorization said: off.
    await removeEdge(rustIdleAlice, w, b).expect(204);
    const [run] = await runsOf(w);
    expect(run?.repository_change_required).toBe(false);
    expect(await queuedPayload(run?.id ?? '')).not.toHaveProperty('repositoryChangeRequired');
  }, 120_000);

  it('a stale replacement, a stale task version, an auditor and another tenant change nothing', async () => {
    const w = await task('Stale replacement', id('repo'));
    await blockOn(w);
    const v = await version(w);
    const first = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later(), repositoryChangeRequired: true },
            ifm(v),
          )
          .expect(200)
      ).body,
    );
    // Opened by one tab, replaced (kept on) by another, then the first tab saves "off".
    const tab = await renderedIntentForm(w, { untick: ['repositoryChangeRequired'] });
    const current = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('hosted'), expiresAt: later(), replacesIntentId: first.id },
            ifm(v),
          )
          .expect(200)
      ).body,
    );
    const stale = await rustAlice.put(`/v1/tasks/${w}/run-intent`, tab.body, ifm(tab.version));
    expect(stale.status).toBe(412);
    expect(stale.body.code).toBe('precondition_failed');
    // A stale task version, an auditor and another tenant are refused too.
    await rustAlice
      .put(`/v1/tasks/${w}/run-intent`, { ...tab.body, replacesIntentId: current.id }, ifm(v + 1))
      .expect(412);
    await carol
      .put(`/v1/tasks/${w}/run-intent`, { ...tab.body, replacesIntentId: current.id }, ifm(v))
      .expect(403);
    await bob
      .put(
        `/v1/tasks/${w}/run-intent`,
        { ...tab.body, replacesIntentId: current.id },
        { ...bh, 'If-Match': `"${v}"` },
      )
      .expect(404);
    await rustAlice
      .put(
        `/v1/tasks/${w}/run-intent`,
        { ...tab.body, replacesIntentId: current.id, repositoryChangeRequired: 'no' },
        ifm(v),
      )
      .expect(400);
    // Nothing changed: the current authorization still requires a change.
    const rows = await intentsOf(w);
    expect(rows.filter((r) => r.state === 'active')).toEqual([
      expect.objectContaining({ id: current.id, repository_change_required: true }),
    ]);
    expect((await detail(w)).runIntent).toMatchObject({
      id: current.id,
      repositoryChangeRequired: true,
    });
  }, 60_000);
});

describe('re-checked when the run actually starts (ADR-0185)', () => {
  it('a write grant lost while the task waited fails the intent before any run', async () => {
    const temp = await agent('temporary-writer');
    const w = await task('Lost write grant', id('repo'));
    const b = await blockOn(w);
    await rustAlice
      .put(
        `/v1/tasks/${w}/run-intent`,
        { agentId: temp.id, expiresAt: later(), repositoryChangeRequired: true },
        ifm(await version(w)),
      )
      .expect(200);
    await alice
      .patch(
        `/v1/agents/${temp.id}`,
        { allowedTools: ['task_details', 'workspace_read'] },
        ifm(temp.version),
      )
      .expect(200);
    await removeEdge(rustIdleAlice, w, b).expect(204);
    expect(await runsOf(w)).toEqual([]);
    const [i] = await intentsOf(w);
    expect(i).toMatchObject({ state: 'failed', run_id: null });
    expect(i?.failure_reason).toMatch(/Requiring a repository change needs/);
  }, 60_000);

  it('a private pool without the capability: the authorization is kept, and the run it starts ends at start with nothing dispatched', async () => {
    const w = await task('Older pool, deferred', id('repo'));
    const b = await blockOn(w);
    const intent = RunIntent.parse(
      (
        await rustAlice
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: id('older'), expiresAt: later(), repositoryChangeRequired: true },
            ifm(await version(w)),
          )
          .expect(200)
      ).body,
    );
    expect(intent.repositoryChangeRequired).toBe(true);
    await heartbeat('Older pool', 'aicos-private-worker/1.3.0');
    script = () => ({ content: 'should never be asked' });
    modelCalls.n = 0;
    // Cleared through the API whose worker runs the start.
    await removeEdge(client(native.publicUrl, 'alice@alpha.test'), w, b).expect(204);
    const [row] = await runsOf(w);
    expect(row?.repository_change_required).toBe(true);
    const done = AgentRun.parse(
      await waitForRun(
        alice,
        tenant,
        row?.id ?? '',
        (r) => r.state !== 'queued' && r.state !== 'running',
        120_000,
      ),
    );
    expect(done.state).toBe('failed');
    expect(done.failureReason).toMatch(
      /repository_change_unavailable: .*aicos-private-worker\/1\.4\.0 or later.*nothing was started/,
    );
    expect(modelCalls.n).toBe(0);
    expect(await q('SELECT 1 FROM pool_jobs WHERE run_id = $1', [done.id])).toEqual([]);
  }, 180_000);
});

describe.skipIf(!dockerUp)('the tested baseline offers the choice (ADR-0185)', () => {
  it('the form’s box pins the requirement with the tested commit; a moved head starts nothing', async () => {
    const { id: repo, s } = await repository('change-paths-baseline');
    const taskId = await task('Baseline with change', repo);
    await alice
      .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
      .expect(200);
    const queuedCheck = BaselineCheck.parse(
      (
        await alice
          .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId: id('hosted') }, ifm(0))
          .expect(202)
      ).body,
    );
    const until = Date.now() + 150_000;
    let c = queuedCheck;
    while (c.status !== 'completed' && c.status !== 'failed') {
      if (Date.now() > until) throw new Error(`check ${c.id} still ${c.status}`);
      await new Promise((res) => setTimeout(res, 500));
      c = BaselineCheck.parse(
        (await alice.get(`/v1/baseline-checks/${queuedCheck.id}`, h).expect(200)).body,
      );
    }
    expect(c.report).toMatchObject({ outcome: 'passed', passed: true });
    // The setup form as rendered: its checkbox fields, the box ticked.
    expect(BASELINE_START_FIELDS.map((f) => f.name)).toContain('repositoryChangeRequired');
    const submit = (ticked: string[]) => {
      const fd = new FormData();
      for (const f of BASELINE_START_FIELDS)
        if (f.kind === 'checkbox' && ticked.includes(f.name)) fd.set(f.name, 'true');
      return idleAlice.post(
        `/v1/tasks/${taskId}/runs`,
        baselineStartBody(fd, { agentId: id('hosted'), repositoryId: repo, checkId: c.id }),
        { ...h, 'Idempotency-Key': randomUUID() },
      );
    };
    // The head moves first: the requirement never bypasses the baseline checks.
    const tested = git(s.dir, 'rev-parse', 'main');
    s.root.commit('acme', 'change-paths-baseline', { 'NOTES.md': 'moved\n' });
    const moved = await submit(['repositoryChangeRequired']);
    expect(moved.status).toBe(409);
    expect(moved.body.code).toBe('baseline_start_stale');
    expect(await runsOf(taskId)).toEqual([]);
    // Tested again at the new head, then started with the box ticked.
    const again = BaselineCheck.parse(
      (
        await alice
          .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId: id('hosted') }, ifm(0))
          .expect(202)
      ).body,
    );
    let c2 = again;
    while (c2.status !== 'completed' && c2.status !== 'failed') {
      if (Date.now() > until + 150_000) throw new Error(`check ${c2.id} still ${c2.status}`);
      await new Promise((res) => setTimeout(res, 500));
      c2 = BaselineCheck.parse(
        (await alice.get(`/v1/baseline-checks/${again.id}`, h).expect(200)).body,
      );
    }
    expect(c2.commitSha).not.toBe(tested);
    const fd = new FormData();
    fd.set('repositoryChangeRequired', 'true');
    const started = await idleAlice
      .post(
        `/v1/tasks/${taskId}/runs`,
        baselineStartBody(fd, { agentId: id('hosted'), repositoryId: repo, checkId: c2.id }),
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(202);
    const run = AgentRun.parse(started.body);
    expect(run).toMatchObject({
      baselineCheckId: c2.id,
      baselineSha: c2.commitSha,
      repositoryChangeRequired: true,
      testRepair: false,
      publishOnlyIfGreen: false,
    });
    expect(await queuedPayload(run.id)).toMatchObject({
      baselineSha: c2.commitSha,
      repositoryChangeRequired: true,
    });
  }, 400_000);
});

describe('plan launch carries the choice on every row (ADR-0185)', () => {
  it('one immediate coding row, one deferred coding row and one text-only row: the refused row leaves no run or intent', async () => {
    const objective = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship real changes' }, h)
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
        { key: 'schema', title: 'Add the order schema' },
        { key: 'notes', title: 'Summarize the order questions' },
        { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
      ],
    });
    script = () => ({ content: PLAN, promptTokens: 10, completionTokens: 10 });
    const draft = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: id('planner') },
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
    const [schema, notes, apiTask] = [t.schema, t.notes, t.api];
    if (!schema || !notes || !apiTask) throw new Error('plan tasks missing');
    const items = [
      {
        taskId: schema.taskId,
        agentId: id('hosted'),
        repositoryId: id('repo'),
        repositoryChangeRequired: true,
        expectedVersion: schema.version,
      },
      // Text-only (no repository): this row alone is refused.
      {
        taskId: notes.taskId,
        agentId: id('hosted'),
        repositoryChangeRequired: true,
        expectedVersion: notes.version,
      },
      {
        taskId: apiTask.taskId,
        agentId: id('hosted'),
        repositoryId: id('repo'),
        repositoryChangeRequired: true,
        expectedVersion: apiTask.version,
      },
    ];
    // An auditor and another tenant launch nothing.
    await carol.post(`/v1/plan-drafts/${draft.id}/launch`, { items }, h).expect(403);
    await bob.post(`/v1/plan-drafts/${draft.id}/launch`, { items }, bh).expect(404);
    await idleAlice
      .post(
        `/v1/plan-drafts/${draft.id}/launch`,
        { items: [{ ...items[0], repositoryChangeRequired: 'yes' }] },
        h,
      )
      .expect(400);
    const res = PlanDraftLaunchResult.parse(
      (await idleAlice.post(`/v1/plan-drafts/${draft.id}/launch`, { items }, h).expect(200)).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[schema.taskId]).toMatchObject({ outcome: 'started', repositoryChangeRequired: true });
    expect(by[notes.taskId]).toMatchObject({ outcome: 'refused' });
    expect(by[notes.taskId]?.reasons[0]?.code).toBe('repository_change_unavailable');
    expect(by[notes.taskId]).not.toHaveProperty('repositoryChangeRequired');
    expect(by[apiTask.taskId]).toMatchObject({
      outcome: 'authorized',
      repositoryChangeRequired: true,
    });
    // The refused row left nothing: no run, no intent, no launch record, still proposed.
    expect(await runsOf(notes.taskId)).toEqual([]);
    expect(await intentsOf(notes.taskId)).toEqual([]);
    expect(await q('SELECT 1 FROM plan_draft_launches WHERE task_id = $1', [notes.taskId])).toEqual(
      [],
    );
    expect((await detail(notes.taskId)).task.state).toBe('proposed');
    expect((await runsOf(schema.taskId))[0]?.repository_change_required).toBe(true);
    expect((await intentsOf(apiTask.taskId))[0]).toMatchObject({
      state: 'active',
      repository_change_required: true,
    });
    const [audit] = await q<{ event_metadata: { items: Record<string, unknown>[] } }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'plan_draft.launched'`,
      [draft.id],
    );
    expect(audit?.event_metadata.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: schema.taskId, repositoryChangeRequired: true }),
        expect.objectContaining({ taskId: apiTask.taskId, repositoryChangeRequired: true }),
      ]),
    );
    // The per-row result the launch step shows.
    const after = PlanDraftLaunchView.parse(
      (await alice.get(`/v1/plan-drafts/${draft.id}/launch`, h).expect(200)).body,
    );
    const launched = Object.fromEntries(after.tasks.map((x) => [x.key, x.launch]));
    expect(launched.schema).toMatchObject({ outcome: 'started', repositoryChangeRequired: true });
    expect(launched.api).toMatchObject({ outcome: 'authorized', repositoryChangeRequired: true });
    expect(launched.notes).toBeNull();
    // The refused text-only row stays launchable without the option, and starts without it.
    const again = PlanDraftLaunchResult.parse(
      (
        await idleAlice
          .post(
            `/v1/plan-drafts/${draft.id}/launch`,
            {
              items: [
                {
                  taskId: notes.taskId,
                  agentId: id('hosted'),
                  expectedVersion: await version(notes.taskId),
                },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(again.items[0]).toMatchObject({ outcome: 'started', repositoryChangeRequired: false });
    expect((await runsOf(notes.taskId))[0]?.repository_change_required).toBe(false);
    // The deferred row: its blocker clears and the run it starts requires a change.
    await removeEdge(rustIdleAlice, apiTask.taskId, schema.taskId).expect(204);
    const [deferred] = await runsOf(apiTask.taskId);
    expect(deferred?.repository_change_required).toBe(true);
    expect(await queuedPayload(deferred?.id ?? '')).toMatchObject({
      repositoryChangeRequired: true,
    });
  }, 120_000);
});
