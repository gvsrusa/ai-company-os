import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const pgClient = pg.Client;
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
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
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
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
 * ADR-0128: the one-repair choice of ADR-0122 in plan launches and run intents. The choice is
 * persisted per item at authorization (false when omitted and on intents recorded before it),
 * passed through the shared run creator on immediate and deferred starts, and re-checked when a
 * dependency clears: a repository or workspace tool gone meanwhile fails the intent visibly with
 * no run and no reservation. Replayed launches and releases start one run per authorization; the
 * deferred run keeps the one-repair ceiling. Real PostgreSQL, Keycloak tokens, Temporal, the
 * planning and coding activities, and the REAL Docker sandbox on REAL git fixtures behind a
 * GitHub stand-in; only the model is scripted.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `deferred-repair-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

const PLAN = JSON.stringify({
  tasks: [
    { key: 'gate', title: 'Agree the order schema' },
    { key: 'fix', title: 'Fix the add helper now' },
    { key: 'docs', title: 'Document the add helper' },
    { key: 'api', title: 'Fix add after the schema', dependsOn: ['gate'] },
    { key: 'later', title: 'Tidy add after the schema', dependsOn: ['gate'] },
  ],
});
const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  '',
].join('\n');
const BROKEN = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'test/add.test.mjs': ADD_TEST,
};

type Step = Partial<ModelResponse>;
/** Coding runs, by task title: what the employee answers at each step. */
const scripts: Record<string, (step: number) => Step> = {};
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    const all = messages.map((m) => m.content).join('\n');
    if (all.includes('PLANNER-ONLY'))
      return { content: PLAN, promptTokens: 10, completionTokens: 10 };
    const title = Object.keys(scripts).find((t) => all.includes(t));
    const step = messages.filter((m) => m.role === 'assistant').length;
    return title ? scripts[title]!(step) : { content: 'Nothing to change.' };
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
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const inADay = () => new Date(Date.now() + 86_400_000).toISOString();
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const runsOf = (taskId: string) =>
  q<{ id: string; test_repair: boolean; initiated_by: string }>(
    'SELECT id, test_repair, initiated_by FROM agent_runs WHERE task_id = $1 ORDER BY created_at',
    [taskId],
  );
const intentsOf = (taskId: string) =>
  q<{ id: string; state: string; test_repair: boolean; run_id: string | null }>(
    'SELECT id, state, test_repair, run_id FROM task_run_intents WHERE task_id = $1 ORDER BY created_at',
    [taskId],
  );
const reservationsOf = (taskId: string) =>
  q(
    'SELECT r.id FROM model_spend_reservations r JOIN agent_runs a ON a.id = r.run_id WHERE a.task_id = $1',
    [taskId],
  );
const finished = (runId: string) =>
  waitForRun(alice, tenant, runId, (r) => r.state !== 'queued' && r.state !== 'running', 240_000);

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
  standIns.set(`acme/${name}`, repoStandIn('acme', name, files));
  return id;
}

async function agent(
  slug: string,
  tools: string[],
  instructions = 'Change the repository as asked.',
) {
  return Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions,
            allowedTools: tools,
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body,
  );
}
const CODING = ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'];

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
  const view = PlanDraftLaunchView.parse(
    (await alice.get(`/v1/plan-drafts/${id}/launch`, h).expect(200)).body,
  );
  return { id, t: Object.fromEntries(view.tasks.map((x) => [x.key, x])) };
}

/** A ready coding task that waits for a fresh open task; returns both ids. */
async function waitingTask(title: string, repositoryId: string | null) {
  const mk = async (t: string, repo: string | null) =>
    (
      await alice
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          {
            title: t,
            description: 'Do it.',
            acceptanceCriteria: ['Done'],
            ...(repo ? { repositoryId: repo } : {}),
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  const gate = await mk(`Gate of ${title}`, null);
  const taskId = await mk(title, repositoryId);
  await alice
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: gate, reason: 'needs it' }, h)
    .expect(201);
  return { gate, taskId };
}
const cancelTask = async (taskId: string) =>
  alice
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'cancelled', reason: 'not needed' },
      ifm((await detail(taskId)).task.version),
    )
    .expect(200);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'deferred-repair');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'deferred-repair-other') };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', ...CODING],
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
  const ref = `env:${tenantSecretPrefix(tenant)}DEFERRED_GH_TOKEN`;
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
  ids.planner = (await agent('planner', ['task_details'], 'PLANNER-ONLY: plan the work.')).id;
  ids.coder = (await agent('coder', CODING)).id;
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order totals' }, h)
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
  ids.repo = await repository('deferred-add', BROKEN);
}, 240_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('the one-repair choice on run intents (ADR-0128)', () => {
  it('is persisted at authorization, defaults to false, and is refused where no run could repair', async () => {
    const coded = await waitingTask('Intent with repair', ids.repo!);
    const v = (await detail(coded.taskId)).task.version;
    const body = { agentId: ids.coder, expiresAt: inADay(), testRepair: true };
    // Auditors cannot authorize; another organization cannot see the task; a stale version is 412.
    await carol.put(`/v1/tasks/${coded.taskId}/run-intent`, body, ifm(v)).expect(403);
    await bob
      .put(`/v1/tasks/${coded.taskId}/run-intent`, body, { ...bh, 'If-Match': `"${v}"` })
      .expect(404);
    await alice.put(`/v1/tasks/${coded.taskId}/run-intent`, body, ifm(v + 1)).expect(412);
    await alice
      .put(`/v1/tasks/${coded.taskId}/run-intent`, { ...body, testRepair: 'yes' }, ifm(v))
      .expect(400);
    const intent = RunIntent.parse(
      (await alice.put(`/v1/tasks/${coded.taskId}/run-intent`, body, ifm(v)).expect(200)).body,
    );
    expect(intent.testRepair).toBe(true);
    expect((await detail(coded.taskId)).runIntent).toMatchObject({
      id: intent.id,
      testRepair: true,
    });
    const audit = await q<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.run_intent.authorized'`,
      [coded.taskId],
    );
    expect(audit[0]!.event_metadata).toMatchObject({ intentId: intent.id, testRepair: true });
    // Replaced without the field: false (as on every intent recorded before the choice existed).
    const plain = RunIntent.parse(
      (
        await alice
          .put(
            `/v1/tasks/${coded.taskId}/run-intent`,
            { agentId: ids.coder, expiresAt: inADay() },
            ifm(v),
          )
          .expect(200)
      ).body,
    );
    expect(plain.testRepair).toBe(false);
    // The choice is fixed: the runtime role may not change it on the row.
    const app = new pgClient({ connectionString: db.runtimeUrl });
    await app.connect();
    try {
      await expect(
        app.query(`UPDATE task_run_intents SET test_repair = true WHERE id = $1`, [plain.id]),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await app.end();
    }
    // No repository: nothing could be tested or published, so the choice is refused.
    const bare = await waitingTask('Intent without repository', null);
    const bv = (await detail(bare.taskId)).task.version;
    const refused = await alice
      .put(`/v1/tasks/${bare.taskId}/run-intent`, body, ifm(bv))
      .expect(409);
    expect(refused.body.code).toBe('test_repair_unavailable');
    // No workspace tools.
    const reader = await agent('reader', ['task_details']);
    const noTools = await alice
      .put(`/v1/tasks/${coded.taskId}/run-intent`, { ...body, agentId: reader.id }, ifm(v))
      .expect(409);
    expect(noTools.body.code).toBe('test_repair_unavailable');
    expect(await intentsOf(bare.taskId)).toEqual([]);
    expect((await intentsOf(coded.taskId)).map((i) => [i.state, i.test_repair])).toEqual([
      ['cancelled', true],
      ['active', false],
    ]);
  });

  it('a workspace tool removed while waiting: the release fails the intent, no run, no reservation', async () => {
    const temp = await agent('temp-coder', CODING);
    const w = await waitingTask('Loses its tools', ids.repo!);
    const v = (await detail(w.taskId)).task.version;
    await alice
      .put(
        `/v1/tasks/${w.taskId}/run-intent`,
        { agentId: temp.id, expiresAt: inADay(), testRepair: true },
        ifm(v),
      )
      .expect(200);
    await alice
      .patch(`/v1/agents/${temp.id}`, { allowedTools: ['task_details'] }, ifm(temp.version))
      .expect(200);
    await cancelTask(w.gate);
    expect(await runsOf(w.taskId)).toEqual([]);
    expect(await reservationsOf(w.taskId)).toEqual([]);
    const d = await detail(w.taskId);
    expect(d.runIntent).toMatchObject({
      status: 'failed',
      failureCode: 'not_ready',
      testRepair: true,
    });
    expect(d.runIntent?.failureReason).toMatch(/repair of failing tests needs/);
  });
});

describe.skipIf(!dockerUp)('the one-repair choice in plan launches (ADR-0128)', () => {
  it('ready opted-in, ready opted-out, blocked opted-in and blocked without the choice; replays start one run each; the deferred run keeps the one-repair ceiling', async () => {
    const { id, t } = await appliedPlan();
    // Started now: nothing to change, so no tests and no pull request.
    scripts['Fix the add helper now'] = () => ({ content: 'Nothing to change.' });
    scripts['Document the add helper'] = () => ({ content: 'Nothing to change.' });
    scripts['Tidy add after the schema'] = () => ({ content: 'Nothing to change.' });
    // The deferred opted-in run: its final tests fail, the repair fails again.
    scripts['Fix add after the schema'] = (step) =>
      step === 0
        ? { toolCalls: [call('workspace_write', { path: 'NOTES.md', content: 'notes\n' })] }
        : step === 1
          ? { content: 'Done.' }
          : step === 2
            ? {
                toolCalls: [
                  call('workspace_write', {
                    path: 'src/add.mjs',
                    content: 'export const add = (a, b) => a * b;\n',
                    // ADR-0159: a whole-file replacement names the revision it replaces.
                    revision: fileRevision('export const add = (a, b) => a - b;\n'),
                  }),
                ],
              }
            : { content: 'Tried a fix.' };
    const item = (key: string, testRepair?: boolean) => ({
      taskId: t[key]!.taskId,
      agentId: ids.coder!,
      repositoryId: ids.repo!,
      expectedVersion: t[key]!.version,
      ...(testRepair === undefined ? {} : { testRepair }),
    });
    const body = {
      items: [item('fix', true), item('docs', false), item('api', true), item('later')],
    };
    const res = PlanDraftLaunchResult.parse(
      (await alice.post(`/v1/plan-drafts/${id}/launch`, body, h).expect(200)).body,
    );
    const by = Object.fromEntries(res.items.map((i) => [i.taskId, i]));
    expect(by[t.fix!.taskId]).toMatchObject({ outcome: 'started' });
    expect(by[t.docs!.taskId]).toMatchObject({ outcome: 'started' });
    expect(by[t.api!.taskId]).toMatchObject({ outcome: 'authorized' });
    expect(by[t.later!.taskId]).toMatchObject({ outcome: 'authorized' });

    // Before the release: two runs with their choices, two intents with theirs, no deferred run.
    expect((await runsOf(t.fix!.taskId)).map((r) => r.test_repair)).toEqual([true]);
    expect((await runsOf(t.docs!.taskId)).map((r) => r.test_repair)).toEqual([false]);
    expect(await runsOf(t.api!.taskId)).toEqual([]);
    expect(await runsOf(t.later!.taskId)).toEqual([]);
    expect((await intentsOf(t.api!.taskId)).map((i) => [i.state, i.test_repair])).toEqual([
      ['active', true],
    ]);
    expect((await intentsOf(t.later!.taskId)).map((i) => [i.state, i.test_repair])).toEqual([
      ['active', false],
    ]);
    const view = PlanDraftLaunchView.parse(
      (await alice.get(`/v1/plan-drafts/${id}/launch`, h).expect(200)).body,
    );
    const vt = Object.fromEntries(view.tasks.map((x) => [x.key, x]));
    expect(vt.fix!.launch?.testRepair).toBe(true);
    expect(vt.docs!.launch?.testRepair).toBe(false);
    expect(vt.api!.launch?.testRepair).toBe(true);
    expect(vt.later!.launch?.testRepair).toBe(false);
    const audit = await q<{ event_metadata: { items: { taskId: string; testRepair: boolean }[] } }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'plan_draft.launched'`,
      [id],
    );
    expect(
      Object.fromEntries(audit[0]!.event_metadata.items.map((i) => [i.taskId, i.testRepair])),
    ).toMatchObject({
      [t.fix!.taskId]: true,
      [t.docs!.taskId]: false,
      [t.api!.taskId]: true,
      [t.later!.taskId]: false,
    });

    // A replayed launch launches nothing new.
    const replay = PlanDraftLaunchResult.parse(
      (await alice.post(`/v1/plan-drafts/${id}/launch`, body, h).expect(200)).body,
    );
    expect(replay.items.map((i) => i.outcome)).toEqual([
      'already_launched',
      'already_launched',
      'already_launched',
      'already_launched',
    ]);
    for (const k of ['fix', 'docs']) await finished((await runsOf(t[k]!.taskId))[0]!.id);

    // The release: the gate is cancelled; each authorization starts exactly one run.
    await cancelTask(t.gate!.taskId);
    // Replayed releases (the dependency edges removed afterwards) start nothing more.
    for (const k of ['api', 'later'])
      await alice.delete(`/v1/tasks/${t[k]!.taskId}/dependencies/${t.gate!.taskId}`, h);
    const api_ = await runsOf(t.api!.taskId);
    const later = await runsOf(t.later!.taskId);
    expect(api_.map((r) => r.test_repair)).toEqual([true]);
    expect(later.map((r) => r.test_repair)).toEqual([false]);
    const me = (await alice.get('/v1/me').expect(200)).body.id as string;
    expect(api_[0]!.initiated_by).toBe(me);
    const intent = (await intentsOf(t.api!.taskId))[0]!;
    expect(intent).toMatchObject({ run_id: api_[0]!.id, test_repair: true });
    const queued = await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'RUN_QUEUED'`,
      [api_[0]!.id],
    );
    expect(queued[0]!.payload).toMatchObject({ testRepair: true, runIntentId: intent.id });

    // The deferred run: one repair offered, the second failing final test publishes a draft.
    const done = AgentRun.parse(await finished(api_[0]!.id));
    expect(done.testRepair).toBe(true);
    const ev = await q<{ type: string; payload: Record<string, unknown> }>(
      'SELECT type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
      [done.id],
    );
    expect(ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(1);
    const reports = ev.filter(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    );
    expect(reports.map((e) => (e.payload.report as { passed: boolean }).passed)).toEqual([
      false,
      false,
    ]);
    const prs = standIns.get('acme/deferred-add')!.pulls;
    expect(prs.filter((x) => x.headBranch.includes(done.id))).toHaveLength(1);
    expect(prs.find((x) => x.headBranch.includes(done.id))!.draft).toBe(true);
    // The original budgets and deadline: the run's limits are the policy's at authorization.
    expect(done.limits).toMatchObject({ maxSteps: 8, maxToolCalls: 8, maxDurationSeconds: 600 });
    await finished(later[0]!.id);
    expect(await runsOf(t.api!.taskId)).toHaveLength(1);
    expect(await runsOf(t.later!.taskId)).toHaveLength(1);

    // Per-item results: a choice no run could honour refuses only its own item.
    const second = await appliedPlan();
    const reader = await agent('plan-reader', ['task_details']);
    const mixed = PlanDraftLaunchResult.parse(
      (
        await alice
          .post(
            `/v1/plan-drafts/${second.id}/launch`,
            {
              items: [
                {
                  taskId: second.t.fix!.taskId,
                  agentId: reader.id,
                  expectedVersion: second.t.fix!.version,
                  testRepair: true,
                },
                {
                  taskId: second.t.docs!.taskId,
                  agentId: ids.coder!,
                  repositoryId: ids.repo!,
                  expectedVersion: second.t.docs!.version,
                },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(mixed.items.map((i) => [i.outcome, i.reasons.map((r) => r.code)])).toEqual([
      ['refused', ['test_repair_unavailable']],
      ['started', []],
    ]);
    expect(await runsOf(second.t.fix!.taskId)).toEqual([]);
    expect((await detail(second.t.fix!.taskId)).task.state).toBe('proposed');
    await finished((await runsOf(second.t.docs!.taskId))[0]!.id);
  }, 600_000);
});
