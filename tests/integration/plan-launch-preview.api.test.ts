import { githubRepositoryTransport } from '../support/github-transport.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  PlanLaunchPreview,
  Project,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { TEST_RUNNER_SPECS, testCommand } from '@aicos/domain';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0139: each plan launch row is previewed for the employee and repository actually selected
 * in it, without attaching the repository: execution environment, the first blocking reason and
 * the tested revision it may start from now. The launch still resolves the check id server-side,
 * reads the provider head and re-checks it inside the item's savepoint. Real PostgreSQL with RLS,
 * Keycloak and Temporal; GitHub is a git stand-in; passing baseline checks are arranged rows
 * (their sandbox run is covered by baseline-checks.api.test.ts), so no Docker is needed.
 */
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
let pool = '';
let objective: ReturnType<typeof Objective.parse>;
const ids: Record<string, string> = {};
const taskQueue = `plan-preview-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'docs', title: 'Write the API guide' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const model = new ScriptedModel(() => ({ content: PLAN, promptTokens: 10, completionTokens: 10 }));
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
  const s = repoStandIn('acme', name, { 'README.md': `# ${name}\n` });
  standIns.set(`acme/${name}`, s);
  return { id, s, name };
}
const head = (r: { s: RepoStandIn }) => git(r.s.dir, 'rev-parse', 'refs/heads/main');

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

/**
 * A passing baseline check of the repository's head on an execution environment, arranged the
 * way a worker records one: requested (the database snapshots the profile), running, completed.
 */
async function passingCheck(
  repo: { id: string; s: RepoStandIn; name: string },
  taskId: string,
  agentId: string,
  workerPoolId: string | null,
) {
  const spec = TEST_RUNNER_SPECS.node_test;
  const log = 'ok 1 - adds\n# pass 1\n';
  const sha = `sha256:${createHash('sha256').update(log).digest('hex')}`;
  const [c] = await q<{ id: string }>(
    `INSERT INTO repository_baseline_checks (tenant_id, company_id, project_id, task_id, agent_id,
       repository_id, connection_id, owner_name, repo_name, default_branch, commit_sha, test_profile,
       runner_image, execution, worker_pool_id, requested_by)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, $3, $4, 'acme', $5, 'main', $6, '{}'::jsonb,
            $7, $8, $9, t.created_by FROM tasks t WHERE t.id = $1 RETURNING id`,
    [
      taskId,
      agentId,
      repo.id,
      connection,
      repo.name,
      head(repo),
      spec.image,
      workerPoolId ? 'pool' : 'platform',
      workerPoolId,
    ],
  );
  await q(
    `UPDATE repository_baseline_checks SET status = 'running', started_at = now() WHERE id = $1`,
    [c!.id],
  );
  const report = {
    runner: 'node_test',
    profileVersion: 0,
    command: testCommand('node_test'),
    image: spec.image,
    outcome: 'passed',
    tests: 1,
    failed: 0,
    passed: true,
    exitCode: 0,
    timedOut: false,
    logSha256: sha,
  };
  await q(
    `UPDATE repository_baseline_checks SET status = 'completed', report = $2, log = $3, log_sha256 = $4,
            finished_at = now() WHERE id = $1`,
    [c!.id, JSON.stringify(report), log, sha],
  );
  return c!.id;
}

async function appliedPlan() {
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
  return id;
}
async function view(draftId: string) {
  const v = PlanDraftLaunchView.parse(
    await compareApiRead(alice.at(native.publicUrl), alice, `/v1/plan-drafts/${draftId}/launch`, h),
  );
  return Object.fromEntries(v.tasks.map((x) => [x.key, x]));
}
const version = async (taskId: string) =>
  (await q<{ version: number }>('SELECT version FROM tasks WHERE id = $1', [taskId]))[0]!.version;
async function attach(taskId: string, repositoryId: string) {
  await alice
    .patch(`/v1/tasks/${taskId}`, { repositoryId }, ifm(await version(taskId)))
    .expect(200);
}
const preview = (
  c: ApiClient,
  draftId: string,
  taskId: string,
  agentId: string,
  repositoryId?: string,
  headers = h,
) => {
  const qs = new URLSearchParams({ taskId, agentId, ...(repositoryId ? { repositoryId } : {}) });
  return c.at(native.publicUrl).get(`/v1/plan-drafts/${draftId}/launch-preview?${qs}`, headers);
};
const ok = async (...a: Parameters<typeof preview>) =>
  PlanLaunchPreview.parse((await preview(...a).expect(200)).body);

/** Nothing a refused item may leave behind (its repository included). */
async function untouched(taskId: string, repositoryId: string | null) {
  const [r] = await q(
    `SELECT (SELECT state FROM tasks WHERE id = $1) AS state,
            (SELECT repository_id FROM tasks WHERE id = $1) AS repository,
            (SELECT count(*)::int FROM task_transitions WHERE task_id = $1 AND to_state = 'ready') AS ready,
            (SELECT count(*)::int FROM task_run_intents WHERE task_id = $1) AS intents,
            (SELECT count(*)::int FROM agent_runs WHERE task_id = $1) AS runs,
            (SELECT count(*)::int FROM plan_draft_launches WHERE task_id = $1) AS launches`,
    [taskId],
  );
  expect(r).toEqual({
    state: 'proposed',
    repository: repositoryId,
    ready: 0,
    intents: 0,
    runs: 0,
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
  tenant = await createTenant(alice, 'plan-preview');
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
  const ref = `env:${tenantSecretPrefix(tenant)}PLAN_PREVIEW_GH_TOKEN`;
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
  ids.hosted = await agent('hosted');
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  pool = issued.id;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  ids.private = await agent('private', pool);
  ids.private2 = await agent('private-two', pool);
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
  other = await createTenant(bob, 'plan-preview-other');
}, 240_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('a launch row previewed for its own selection', () => {
  it('hosted → private → hosted: each answer describes the employee asked about', async () => {
    ids.draft = await appliedPlan();
    ids.repoA = (await repository('preview-a')).id;
    const t = await view(ids.draft);
    await attach(t.schema!.taskId, ids.repoA);
    const repoA = { id: ids.repoA, s: standIns.get('acme/preview-a')!, name: 'preview-a' };
    ids.hostedCheck = await passingCheck(repoA, t.schema!.taskId, ids.hosted!, null);
    const v = await version(t.schema!.taskId);

    // Asked out of order, each answer is keyed to its own task version, employee, repository.
    const [hostedA, priv, hostedB] = await Promise.all([
      ok(alice, ids.draft, t.schema!.taskId, ids.hosted!),
      ok(alice, ids.draft, t.schema!.taskId, ids.private!),
      ok(alice, ids.draft, t.schema!.taskId, ids.hosted!),
    ]);
    for (const x of [hostedA, priv, hostedB])
      expect(x).toMatchObject({
        taskId: t.schema!.taskId,
        taskVersion: v,
        repositoryId: ids.repoA,
      });
    expect(hostedA).toMatchObject({
      agentId: ids.hosted,
      execution: 'platform',
      workerPoolId: null,
      blocking: null,
      waits: false,
      tested: {
        checkId: ids.hostedCheck,
        commitSha: head(repoA),
        repositoryName: 'acme/preview-a',
      },
    });
    expect(hostedB).toEqual(hostedA);
    // The private employee's environment has no passing check: no hosted check is offered.
    expect(priv).toMatchObject({
      agentId: ids.private,
      execution: 'pool',
      workerPoolId: pool,
      workerPoolName: 'Pool',
      tested: null,
    });
    expect(priv.testedNote).toMatch(/No baseline check of acme\/preview-a/);
  });

  it('a proposed repository is previewed without being attached', async () => {
    const repoB = await repository('preview-b');
    ids.repoB = repoB.id;
    const t = await view(ids.draft!);
    const docs = t.docs!.taskId;
    // The check of the proposed repository is arranged for a sibling task: a check belongs to
    // its repository and environment, not to the task it was requested from.
    ids.checkB = await passingCheck(repoB, t.schema!.taskId, ids.hosted!, null);
    const before = await q(`SELECT repository_id, version FROM tasks WHERE id = $1`, [docs]);
    const audits = await q(`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = $1`, [
      docs,
    ]);
    const none = await ok(alice, ids.draft!, docs, ids.hosted!);
    expect(none).toMatchObject({ repositoryId: null, tested: null });
    expect(none.testedNote).toBeNull();
    const withB = await ok(alice, ids.draft!, docs, ids.hosted!, repoB.id);
    expect(withB).toMatchObject({
      repositoryId: repoB.id,
      repositoryName: 'acme/preview-b',
      tested: { checkId: ids.checkB },
    });
    // Changing the repository changes the offered revision: the pin of A is never offered.
    const withA = await ok(alice, ids.draft!, docs, ids.hosted!, ids.repoA);
    expect(withA.tested?.checkId).toBe(ids.hostedCheck);
    // Nothing was attached or recorded.
    expect(await q(`SELECT repository_id, version FROM tasks WHERE id = $1`, [docs])).toEqual(
      before,
    );
    expect(
      await q(`SELECT count(*)::int AS n FROM audit_events WHERE resource_id = $1`, [docs]),
    ).toEqual(audits);
  });

  it('refuses a repository of another project, another tenant, another company’s employee', async () => {
    const t = await view(ids.draft!);
    const foreignRepo = randomUUID();
    const r = await ok(alice, ids.draft!, t.docs!.taskId, ids.hosted!, foreignRepo);
    expect(r).toMatchObject({ repositoryId: null, tested: null });
    expect(r.blocking).toMatchObject({ code: 'not_found' });
    await preview(alice, ids.draft!, t.docs!.taskId, randomUUID()).expect(404);
    await preview(alice, ids.draft!, randomUUID(), ids.hosted!).expect(404);
    await preview(bob, ids.draft!, t.docs!.taskId, ids.hosted!, undefined, {
      'X-Tenant-Id': other,
    }).expect(404);
    await alice
      .get(`/v1/plan-drafts/${ids.draft}/launch-preview?taskId=${t.docs!.taskId}`, h)
      .expect(400);
    // An auditor may read the preview, but is never offered a revision to start from.
    const aud = await ok(carol, ids.draft!, t.schema!.taskId, ids.hosted!);
    expect(aud).toMatchObject({ execution: 'platform', tested: null });
  });

  it('a waiting row is never offered a tested revision', async () => {
    const t = await view(ids.draft!);
    await attach(t.api!.taskId, ids.repoA!);
    const r = await ok(alice, ids.draft!, t.api!.taskId, ids.hosted!);
    expect(r).toMatchObject({ waits: true, tested: null });
    expect(r.testedNote).toMatch(/waits for "Design the order schema"/);
  });
});

describe('two employees on one pool share a check; the launch re-checks every pin', () => {
  it('moved head, dependency added after preview, another pool employee: refused rows change nothing; the valid sibling starts once', async () => {
    const draft = await appliedPlan();
    const one = await repository('launch-one');
    const two = await repository('launch-two');
    const three = await repository('launch-three');
    let t = await view(draft);
    await attach(t.schema!.taskId, one.id);
    // A passing check on the pool, requested for the first pool employee.
    const pooled = await passingCheck(one, t.schema!.taskId, ids.private!, pool);
    // The second employee of the same pool is offered the same check.
    const shared = await ok(alice, draft, t.schema!.taskId, ids.private2!);
    expect(shared).toMatchObject({ execution: 'pool', tested: { checkId: pooled } });
    // Docs: the repository is only proposed; its check is current now, then the branch moves.
    const movedCheck = await passingCheck(two, t.schema!.taskId, ids.hosted!, null);
    const docsPreview = await ok(alice, draft, t.docs!.taskId, ids.hosted!, two.id);
    expect(docsPreview.tested?.checkId).toBe(movedCheck);
    two.s.root.commit('acme', two.name, { 'NOTES.md': 'moved\n' });
    const stalePreview = await ok(alice, draft, t.docs!.taskId, ids.hosted!, two.id);
    expect(stalePreview.tested).toBeNull();
    expect(stalePreview.testedNote).toMatch(/moved since the passing check/);
    // Api: previewed with no dependency on another repository... then made to wait.
    const apiCheck = await passingCheck(three, t.schema!.taskId, ids.hosted!, null);
    await alice
      .delete(`/v1/tasks/${t.api!.taskId}/dependencies/${t.schema!.taskId}`, h)
      .expect((res) => expect([200, 204]).toContain(res.status));
    const apiPreview = await ok(alice, draft, t.api!.taskId, ids.hosted!, three.id);
    expect(apiPreview).toMatchObject({ waits: false, tested: { checkId: apiCheck } });
    await alice
      .post(
        `/v1/tasks/${t.api!.taskId}/dependencies`,
        { dependsOnTaskId: t.docs!.taskId, reason: 'The guide describes it' },
        h,
      )
      .expect(201);
    t = await view(draft);
    const body = {
      items: [
        {
          taskId: t.schema!.taskId,
          agentId: ids.private2,
          expectedVersion: t.schema!.version,
          baselineCheckId: pooled,
        },
        {
          taskId: t.docs!.taskId,
          agentId: ids.hosted,
          repositoryId: two.id,
          expectedVersion: t.docs!.version,
          baselineCheckId: movedCheck,
        },
        {
          taskId: t.api!.taskId,
          agentId: ids.hosted,
          repositoryId: three.id,
          expectedVersion: t.api!.version,
          baselineCheckId: apiCheck,
        },
      ],
    };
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
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'refused', runId: null });
    expect(by[t.docs!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_stale' });
    expect(by[t.api!.taskId]).toMatchObject({ outcome: 'refused', runId: null });
    expect(by[t.api!.taskId]!.reasons[0]).toMatchObject({ code: 'baseline_start_unavailable' });
    // Refused rows: no attachment, ready transition, intent or run.
    await untouched(t.docs!.taskId, null);
    await untouched(t.api!.taskId, null);
    // The valid sibling started once, pinned to the shared pool check.
    expect(
      await q('SELECT baseline_check_id, agent_id FROM agent_runs WHERE task_id = $1', [
        t.schema!.taskId,
      ]),
    ).toEqual([{ baseline_check_id: pooled, agent_id: ids.private2 }]);
    const replay = await alice
      .at(native.publicUrl)
      .post(`/v1/plan-drafts/${draft}/launch`, body, { ...h, 'Idempotency-Key': key })
      .expect(200);
    expect(replay.body).toEqual(res);
    expect(
      await q('SELECT id FROM agent_runs WHERE task_id = $1', [t.schema!.taskId]),
    ).toHaveLength(1);
  });
});
