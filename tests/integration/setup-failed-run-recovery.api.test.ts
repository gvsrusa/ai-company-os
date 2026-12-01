import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodingSetup, ExecutionPolicy, InvitationCreated, RunIntent, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0133: beside a failed first coding run, the checklist offers the next permitted task
 * action, derived from the task's state and version, the caller's role and any active run
 * authorization: "Move task to Ready" for a failed task, the run preview for a task already back
 * in Ready, and nothing but the work it waits for while an authorized start waits. The failed run
 * stays inspectable; stale tabs make at most one transition and one start; a concurrent
 * cancellation or a replacement run invalidates the old action; reading creates nothing and
 * activation still waits for a person's acceptance. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let company: string;
let coder: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
type Setup = ReturnType<typeof CodingSetup.parse>;
const stepOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;
const setup = async (project: string, who = alice) =>
  CodingSetup.parse(
    (await who.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(200))
      .body,
  );

async function projectWithRepo(slug: string) {
  const project = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: project },
        h,
      )
      .expect(201)
  ).body.id as string;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
      [tenant, company, ids.alice],
    )
  ).rows[0]!.id;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [repo, conn],
  );
  return { project, repo };
}
async function task(project: string, title: string, repositoryId: string) {
  return Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title, repositoryId }, h).expect(201))
      .body,
  ).id;
}
/** Task states only a run or review reaches, arranged (the database checks each move). */
const runTo = async (taskId: string, ...states: string[]) => {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
};
/** A coding run as the worker records it (this suite runs no worker). */
async function codingRun(
  taskId: string,
  projectId: string,
  state: 'failed' | 'queued',
  outcome = 'failed',
) {
  const ended = state === 'failed';
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason)
       VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x',$7,'{}',ARRAY['workspace_read','workspace_write'],$8,'{}',$9,
               CASE WHEN $10 THEN now() END, CASE WHEN $10 THEN $11 END, CASE WHEN $10 THEN 'model timed out' END)
       RETURNING id`,
      [
        tenant,
        company,
        projectId,
        taskId,
        coder,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
        state,
        ended,
        outcome,
      ],
    )
  ).rows[0]!.id;
}
/** Cancel through the API, as the founder does (failed → cancelled). */
async function cancel(taskId: string) {
  const v = (
    await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [taskId])
  ).rows[0]!.version;
  await alice
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'cancelled', reason: 'wrong approach' },
      { ...h, 'If-Match': `"${v}"` },
    )
    .expect(200);
}
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM tasks WHERE tenant_id = $1) AS tasks,
              (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT string_agg(id || ':' || version || ':' || state, ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0];

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'setup-recovery');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'setup-recovery-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:4b'],
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  coder = (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug: 'cody',
          name: 'Cody',
          roleTitle: 'Engineer',
          instructions: 'Change the code.',
          allowedTools: ['workspace_read', 'workspace_write'],
          modelRoutes: ['ollama:qwen3:4b'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

const version = async (taskId: string) =>
  (await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [taskId]))
    .rows[0]!.version;
const move = (taskId: string, v: number, to = 'ready', who = alice) =>
  who.post(
    `/v1/tasks/${taskId}/transitions`,
    { to, reason: 'try again' },
    { ...h, 'If-Match': `"${v}"` },
  );
const readyMoves = async (taskId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM task_transitions WHERE task_id = $1 AND from_state = 'failed' AND to_state = 'ready'`,
      [taskId],
    )
  ).rows[0]!.n;
const runsOf = async (taskId: string) =>
  (await db.su.query(`SELECT id FROM agent_runs WHERE task_id = $1`, [taskId])).rows.length;

describe('the next task action beside a failed first run (ADR-0133)', () => {
  it('a failed task: Move task to Ready, then its run preview; stale tabs make one transition and one start', async () => {
    const { project, repo } = await projectWithRepo('retry-failed');
    const t = await task(project, 'Fix checkout', repo);
    await runTo(t, 'ready', 'running', 'failed');
    const run = await codingRun(t, project, 'failed');
    const v = await version(t);

    const before = await sideEffects();
    const s = await setup(project);
    const inspect = stepOf(s, 'inspect_result');
    expect(inspect).toMatchObject({
      state: 'todo',
      subject: { type: 'run', id: run },
      nextAction: {
        kind: 'retry_task',
        label: 'Move task to Ready',
        permitted: true,
        target: { type: 'task', id: t },
      },
      recovery: {
        kind: 'move_to_ready',
        taskId: t,
        taskState: 'failed',
        taskVersion: v,
        failedRunId: run,
        permitted: true,
        waitsFor: null,
        authorization: null,
      },
    });
    expect(inspect.links[0]).toEqual({
      label: 'Inspect failed run',
      subject: { type: 'run', id: run },
    });
    expect(s.activation).toBeNull();
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('waiting');
    // A read-only teammate inspects the failure but is not offered the move.
    const audit = stepOf(await setup(project, carol), 'inspect_result');
    expect(audit.links[0]).toEqual({
      label: 'Inspect failed run',
      subject: { type: 'run', id: run },
    });
    expect(audit.nextAction).toMatchObject({ kind: 'retry_task', permitted: false });
    expect(audit.nextAction!.label).toMatch(/can: move task to ready$/);
    expect(audit.recovery).toMatchObject({ kind: 'move_to_ready', permitted: false });
    await carol.get(`/v1/agent-runs/${run}`, h).expect(200);
    await move(t, v, 'ready', carol).expect(403);
    expect(await sideEffects()).toEqual(before);
    // Another tenant sees nothing.
    await bob.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, bh).expect(404);

    // Two stale tabs submit the same move: one transition.
    const [a, b] = await Promise.all([move(t, v), move(t, v)]);
    expect([a.status, b.status].sort()).toEqual([200, 412]);
    expect(await readyMoves(t)).toBe(1);

    // Back in Ready: the run preview, with the failed run's employee and the task's repository.
    const ready = stepOf(await setup(project), 'inspect_result');
    expect(ready).toMatchObject({
      nextAction: {
        kind: 'start_run',
        label: 'Open the run preview',
        permitted: true,
        target: { type: 'task', id: t, agentId: coder, repositoryId: repo },
      },
      recovery: { kind: 'start_run', taskState: 'ready', taskVersion: v + 1 },
    });
    expect(ready.links[0]).toMatchObject({ label: 'Inspect failed run' });
    // The old move is void.
    await move(t, v).expect(412);

    // Two tabs start from the preview: one run.
    const starts = await Promise.all([
      alice.post(`/v1/tasks/${t}/runs`, { agentId: coder, expectedRepositoryId: repo }, h),
      alice.post(`/v1/tasks/${t}/runs`, { agentId: coder, expectedRepositoryId: repo }, h),
    ]);
    expect(starts.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(await runsOf(t)).toBe(2);
    // The replacement run invalidates the old actions; the failed attempt stays in the history.
    await move(t, v + 1).expect(412);
    const after = await setup(project);
    const replaced = stepOf(after, 'inspect_result');
    expect(replaced.nextAction).toMatchObject({ kind: 'inspect_run', label: 'Follow the run' });
    expect(replaced.recovery ?? null).toBeNull();
    expect(replaced.links).toContainEqual({
      label: 'First attempt (failed)',
      subject: { type: 'run', id: run },
    });
    expect(after.firstCodingRun).toMatchObject({ id: run, state: 'failed' });
    expect(after.activation).toBeNull();
  });

  it('a dispatch refusal that already restored Ready: the run preview, no move', async () => {
    const { project, repo } = await projectWithRepo('dispatch-refused');
    const t = await task(project, 'Refused dispatch', repo);
    await runTo(t, 'ready');
    const run = await codingRun(t, project, 'failed', 'dispatch_failed');
    const s = stepOf(await setup(project), 'inspect_result');
    expect(s).toMatchObject({
      nextAction: {
        kind: 'start_run',
        permitted: true,
        target: { type: 'task', id: t, agentId: coder, repositoryId: repo },
      },
      recovery: { kind: 'start_run', taskState: 'ready', failedRunId: run },
    });
    expect(s.links[0]).toEqual({ label: 'Inspect failed run', subject: { type: 'run', id: run } });
    // No failed → ready move exists for a ready task.
    await move(t, await version(t)).expect(409);
    const audit = stepOf(await setup(project, carol), 'inspect_result');
    expect(audit.nextAction).toMatchObject({ kind: 'start_run', permitted: false });
  });

  it('a waiting authorization moves the task itself; a changed task voids it', async () => {
    const { project, repo } = await projectWithRepo('waiting-intent');
    const t = await task(project, 'Ship refunds', repo);
    const gate = await task(project, 'Agree refund policy', repo);
    await runTo(t, 'ready', 'running', 'failed');
    const run = await codingRun(t, project, 'failed');
    await alice
      .post(
        `/v1/tasks/${t}/dependencies`,
        { dependsOnTaskId: gate, reason: 'needs the policy' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const v = await version(t);
    const intent = RunIntent.parse(
      (
        await alice
          .put(
            `/v1/tasks/${t}/run-intent`,
            { agentId: coder, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
            { ...h, 'If-Match': `"${v}"` },
          )
          .expect(200)
      ).body,
    );
    const s = stepOf(await setup(project), 'inspect_result');
    expect(s).toMatchObject({
      nextAction: { kind: 'prepare_task', target: { type: 'task', id: gate } },
      recovery: {
        kind: 'await_authorization',
        permitted: false,
        failedRunId: run,
        waitsFor: { taskId: gate, title: 'Agree refund policy' },
        authorization: { intentId: intent.id, agentName: 'Cody', taskVersion: v, current: true },
      },
    });
    expect(s.evidence).toContain(
      'When that is accepted, the authorization moves "Ship refunds" to Ready and starts the run itself',
    );
    expect(s.links[0]).toMatchObject({ label: 'Inspect failed run' });
    // Moving it now is refused (it waits); nothing changed.
    await move(t, v).expect(409);
    expect(await readyMoves(t)).toBe(0);
    // An edit of the task voids the authorization; the checklist says so.
    await alice
      .patch(`/v1/tasks/${t}`, { title: 'Ship partial refunds' }, { ...h, 'If-Match': `"${v}"` })
      .expect(200);
    const voided = stepOf(await setup(project), 'inspect_result');
    expect(voided).toMatchObject({
      nextAction: { kind: 'prepare_task', label: 'Authorize the start again' },
      recovery: { kind: 'await_authorization', authorization: { current: false } },
    });
    expect(voided.evidence).toMatch(/will not start when "Agree refund policy" is accepted/);
  });

  it('a concurrent cancellation invalidates the move', async () => {
    const { project, repo } = await projectWithRepo('cancelled-meanwhile');
    const t = await task(project, 'Doomed', repo);
    await runTo(t, 'ready', 'running', 'failed');
    await codingRun(t, project, 'failed');
    const shown = stepOf(await setup(project), 'inspect_result').recovery!;
    expect(shown.kind).toBe('move_to_ready');
    await cancel(t);
    await move(t, shown.taskVersion).expect(412);
    expect(await readyMoves(t)).toBe(0);
    const s = await setup(project);
    expect(s.steps.some((x) => x.recovery)).toBe(false);
    expect(s.firstCodingRun).toMatchObject({ taskId: t, taskState: 'cancelled' });
  });
});
