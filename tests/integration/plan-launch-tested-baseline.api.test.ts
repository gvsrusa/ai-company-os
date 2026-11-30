import { githubRepositoryTransport } from '../support/github-transport.js';
import { startNative, stopNative } from '../support/native-api.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaselineCheck,
  ExecutionPolicy,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  Project,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0133: "Start from this tested revision" for the items of a plan launch that start now.
 * Only the check id is sent; the API reads the provider head before the launch transaction and
 * re-checks the check with the direct-start validation (ADR-0128) inside each item's savepoint.
 * A refused pin leaves no ready transition, run intent, run, dispatch or reservation for its
 * item; a valid one pins the run, which prepares the tested commit even after the branch moves.
 * Real PostgreSQL, Keycloak, Temporal and the Docker sandbox on git fixtures behind a GitHub
 * stand-in; only the model is scripted.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let transport: Awaited<ReturnType<typeof githubRepositoryTransport>>;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let other: string;
let h: Record<string, string>;
let connection = '';
let objective: ReturnType<typeof Objective.parse>;
const ids: Record<string, string> = {};
const taskQueue = `plan-baseline-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'docs', title: 'Write the API guide' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
let mode: 'plan' | 'code' = 'plan';
const model = new ScriptedModel(() =>
  mode === 'plan'
    ? { content: PLAN, promptTokens: 10, completionTokens: 10 }
    : { content: 'Nothing to change.', promptTokens: 10, completionTokens: 10 },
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
  const s = repoStandIn('acme', name, PASSING);
  standIns.set(`acme/${name}`, s);
  return { id, s, name };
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
          instructions: 'Change the repository as asked. /no_think',
          allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
          modelRoutes: [SCRIPTED],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function appliedPlan() {
  mode = 'plan';
  const r = await alice
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: ids.planner },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  const until = Date.now() + 60_000;
  let d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
  while (d.status === 'draft' || d.status === 'generating') {
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
    d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
  }
  await alice.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)).expect(200);
  mode = 'code';
  return id;
}
async function view(draftId: string) {
  const v = PlanDraftLaunchView.parse(
    (await alice.get(`/v1/plan-drafts/${draftId}/launch`, h).expect(200)).body,
  );
  return Object.fromEntries(v.tasks.map((x) => [x.key, x]));
}
const version = async (taskId: string) =>
  (await q<{ version: number }>('SELECT version FROM tasks WHERE id = $1', [taskId]))[0]!.version;
/** Attach the repository before the check (a check tests the task's repository). */
async function attach(taskId: string, repositoryId: string) {
  await alice
    .patch(`/v1/tasks/${taskId}`, { repositoryId }, ifm(await version(taskId)))
    .expect(200);
}

/** A real baseline check of the selection, to its end. */
async function check(taskId: string, agentId: string) {
  const queued = BaselineCheck.parse(
    (await alice.post(`/v1/tasks/${taskId}/baseline-checks`, { agentId }, ifm(0)).expect(202)).body,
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

/** Nothing a refused item may leave behind: its state, history, intents, runs, reservations. */
async function untouched(taskId: string, state = 'proposed') {
  const [r] = await q(
    `SELECT (SELECT state FROM tasks WHERE id = $1) AS state,
            (SELECT count(*)::int FROM task_transitions WHERE task_id = $1 AND to_state = 'ready') AS ready,
            (SELECT count(*)::int FROM task_run_intents WHERE task_id = $1) AS intents,
            (SELECT count(*)::int FROM agent_runs WHERE task_id = $1) AS runs,
            (SELECT count(*)::int FROM run_dispatches WHERE task_id = $1) AS dispatches,
            (SELECT count(*)::int FROM model_spend_reservations r
               JOIN agent_runs a ON a.id = r.run_id WHERE a.task_id = $1) AS reservations,
            (SELECT count(*)::int FROM plan_draft_launches WHERE task_id = $1) AS launches`,
    [taskId],
  );
  expect(r).toEqual({
    state,
    ready: 0,
    intents: 0,
    runs: 0,
    dispatches: 0,
    reservations: 0,
    launches: 0,
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue, github: repoFor as never });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, () => model, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-baseline');
  h = { 'X-Tenant-Id': tenant };
  const inv = (
    await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)
  ).body as { code: string };
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
        allowedModelRoutes: [SCRIPTED],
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
  const ref = `env:${tenantSecretPrefix(tenant)}PLAN_BASELINE_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  transport = await githubRepositoryTransport(repoFor);
  native = await startNative(db.runtimeUrl, {
    ...transport.env,
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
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
  ids.planner = await agent('planner');
  ids.coder = await agent('coder');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  ids.pooled = await agent('pooled', pool.id);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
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
  other = await createTenant(bob, 'plan-baseline-other');
}, 240_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe.skipIf(!dockerUp)('plan launch from a tested revision (ADR-0133)', () => {
  it('one valid and one stale pin: only the valid item starts, pinned through a later branch move; a waiting item is refused; a replay returns the original outcome', async () => {
    const draft = await appliedPlan();
    const one = await repository('plan-pinned');
    const two = await repository('plan-stale');
    let t = await view(draft);
    await attach(t.schema!.taskId, one.id);
    await attach(t.docs!.taskId, two.id);
    await attach(t.api!.taskId, one.id);
    const tested = await check(t.schema!.taskId, ids.coder!);
    const moved = await check(t.docs!.taskId, ids.coder!);
    expect(tested.report).toMatchObject({ outcome: 'passed', passed: true });
    expect(moved.report).toMatchObject({ outcome: 'passed', passed: true });
    // The second repository moves before authorization.
    const ahead = two.s.root.commit('acme', two.name, { 'NOTES.md': 'moved\n' });
    t = await view(draft);
    const body = {
      items: [
        {
          taskId: t.schema!.taskId,
          agentId: ids.coder,
          expectedVersion: t.schema!.version,
          baselineCheckId: tested.id,
        },
        {
          taskId: t.docs!.taskId,
          agentId: ids.coder,
          expectedVersion: t.docs!.version,
          baselineCheckId: moved.id,
        },
        // Waits for "schema": a tested revision pins an immediate start only.
        {
          taskId: t.api!.taskId,
          agentId: ids.coder,
          expectedVersion: t.api!.version,
          baselineCheckId: tested.id,
        },
      ],
    };
    // An auditor cannot launch; another organization cannot see the draft.
    await carol.at(native.publicUrl).post(`/v1/plan-drafts/${draft}/launch`, body, h).expect(403);
    await bob
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${draft}/launch`, body, { 'X-Tenant-Id': other })
      .expect(404);
    const key = randomUUID();
    const res = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${draft}/launch`, body, { ...h, 'Idempotency-Key': key })
          .expect(200)
      ).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[t.schema!.taskId]).toMatchObject({ outcome: 'started', intentId: null });
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'refused', runId: null, intentId: null });
    expect(by[t.docs!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_stale' });
    expect(by[t.docs!.taskId]!.reasons[0]!.message).toContain(
      `moved from the tested ${moved.commitSha.slice(0, 12)} to ${ahead.slice(0, 12)}`,
    );
    expect(by[t.api!.taskId]).toMatchObject({ outcome: 'refused', runId: null, intentId: null });
    expect(by[t.api!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_unavailable' });
    expect(by[t.api!.taskId]!.reasons[0]!.message).toMatch(
      /now waits for "Design the order schema"/,
    );
    await untouched(t.docs!.taskId);
    await untouched(t.api!.taskId);

    // The valid item's run is pinned, by the database, to the tested commit.
    const runId = by[t.schema!.taskId]!.runId!;
    expect(
      await q('SELECT baseline_check_id, baseline_sha FROM agent_runs WHERE id = $1', [runId]),
    ).toEqual([{ baseline_check_id: tested.id, baseline_sha: tested.commitSha }]);
    // The branch moves after authorization: the run still prepares the tested commit.
    const later = one.s.root.commit('acme', one.name, { 'NOTES.md': 'after\n' });
    expect(later).not.toBe(tested.commitSha);
    const done = await waitForRun(
      alice,
      tenant,
      runId,
      (r) => r.state !== 'queued' && r.state !== 'running',
      180_000,
    );
    expect(done.state).toBe('succeeded');
    const [ws] = await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'WORKSPACE_PREPARED'`,
      [runId],
    );
    expect(ws!.payload).toMatchObject({
      baseSha: tested.commitSha,
      testedBaseline: { checkId: tested.id, sha: tested.commitSha },
    });
    expect(git(one.s.dir, 'rev-parse', 'main')).toBe(later);
    expect(one.s.tarballs).not.toContain(later);
    // The launch view shows the pin; the audit records the check id per item.
    expect((await view(draft)).schema!.launch).toMatchObject({
      outcome: 'started',
      runId,
      baselineSha: tested.commitSha,
    });
    const [audit] = await q<{ event_metadata: { items: Record<string, unknown>[] } }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'plan_draft.launched'`,
      [draft],
    );
    expect(audit!.event_metadata.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ taskId: t.schema!.taskId, baselineCheckId: tested.id }),
      ]),
    );

    // Duplicate submit: the same key returns the original outcome, and creates nothing.
    const replay = await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${draft}/launch`, body, { ...h, 'Idempotency-Key': key })
      .expect(200);
    expect(replay.body).toEqual(res);
    // A new submission reports the started item as already launched; the others refuse again.
    const again = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(`/v1/plan-drafts/${draft}/launch`, body, { ...h, 'Idempotency-Key': randomUUID() })
          .expect(200)
      ).body,
    );
    expect(again.items.find((i) => i.taskId === t.schema!.taskId)).toMatchObject({
      outcome: 'already_launched',
      runId,
    });
    expect(
      await q('SELECT id FROM agent_runs WHERE task_id = $1', [t.schema!.taskId]),
    ).toHaveLength(1);
    await untouched(t.docs!.taskId);
    await untouched(t.api!.taskId);
  }, 600_000);

  it('another tenant’s check, another execution environment and a reviewed-PR continuation refuse only their item', async () => {
    const draft = await appliedPlan();
    const repo = await repository('plan-refusals');
    let t = await view(draft);
    await attach(t.schema!.taskId, repo.id);
    await attach(t.docs!.taskId, repo.id);
    const tested = await check(t.schema!.taskId, ids.coder!);
    expect(tested.report).toMatchObject({ outcome: 'passed', passed: true });
    // A passing check row of another tenant (arranged; only its id crosses the boundary).
    const foreign = randomUUID();
    await q(`SET session_replication_role = replica`);
    await q(
      `INSERT INTO repository_baseline_checks (id, tenant_id, company_id, project_id, task_id, agent_id, repository_id, connection_id, owner_name, repo_name, default_branch, commit_sha, test_profile, runner_image, execution, status, report, requested_by, deadline_at, finished_at, started_at, created_at, log, log_sha256)
       SELECT $1, $2, gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), repository_id, connection_id, owner_name, repo_name, default_branch, commit_sha, test_profile, runner_image, execution, 'completed', report, requested_by, deadline_at, finished_at, started_at, created_at, log, log_sha256
         FROM repository_baseline_checks WHERE id = $3`,
      [foreign, other, tested.id],
    );
    // The docs task continues a reviewed pull request (ADR-0074), as a rework recorded it.
    const x = randomUUID();
    await q(
      `INSERT INTO task_transitions (id, tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       SELECT $1, tenant_id, company_id, id, 'in_review', 'ready', 'human', created_by, 'continue it', gen_random_uuid() FROM tasks WHERE id = $2`,
      [x, t.docs!.taskId],
    );
    await q(
      `INSERT INTO rework_continuations (tenant_id, company_id, task_id, transition_id, pull_request_id, repository_id, pr_number, head_sha, head_branch, base_branch, base_sha, created_by)
       SELECT tenant_id, company_id, id, $1, gen_random_uuid(), repository_id, 7, $3, 'aicos/x', 'main', $3, created_by FROM tasks WHERE id = $2`,
      [x, t.docs!.taskId, tested.commitSha],
    );
    await q(`SET session_replication_role = DEFAULT`);
    t = await view(draft);
    const res = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${draft}/launch`,
            {
              items: [
                // The pooled employee runs elsewhere than the check did.
                {
                  taskId: t.schema!.taskId,
                  agentId: ids.pooled,
                  expectedVersion: t.schema!.version,
                  baselineCheckId: tested.id,
                },
                {
                  taskId: t.docs!.taskId,
                  agentId: ids.coder,
                  expectedVersion: t.docs!.version,
                  baselineCheckId: tested.id,
                },
                {
                  taskId: t.api!.taskId,
                  agentId: ids.coder,
                  expectedVersion: t.api!.version,
                  baselineCheckId: foreign,
                },
              ],
            },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(200)
      ).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[t.schema!.taskId]).toMatchObject({ outcome: 'refused' });
    expect(by[t.schema!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_stale' });
    expect(by[t.schema!.taskId]!.reasons[0]!.message).toMatch(/private worker pool/);
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'refused' });
    expect(by[t.docs!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_unavailable' });
    expect(by[t.docs!.taskId]!.reasons[0]!.message).toMatch(/continues the pull request/);
    expect(by[t.api!.taskId]).toMatchObject({ outcome: 'refused' });
    expect(by[t.api!.taskId]!.reasons[0]).toMatchObject({ code: 'not_found' });
    await untouched(t.schema!.taskId);
    await untouched(t.api!.taskId);
    // The arranged task stayed as it was (proposed, its arranged history only).
    expect(
      await q(
        `SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND from_state <> 'in_review'`,
        [t.docs!.taskId],
      ),
    ).toEqual([{ n: 0 }]);
    expect(await q('SELECT id FROM agent_runs WHERE task_id = $1', [t.docs!.taskId])).toEqual([]);
    // The same items without a pin follow the ordinary rules: the pin was the only refusal.
    const plain = PlanDraftLaunchResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/plan-drafts/${draft}/launch`,
            {
              items: [
                {
                  taskId: t.api!.taskId,
                  agentId: ids.coder,
                  expectedVersion: t.api!.version,
                },
              ],
            },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(200)
      ).body,
    );
    expect(plain.items[0]).toMatchObject({ outcome: 'authorized', runId: null });
  }, 600_000);
});
