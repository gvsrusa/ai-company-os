import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodingSetup, ExecutionPolicy, InvitationCreated, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0108: before activation, when every coding run so far belongs to a cancelled task, the
 * first-run checklist resumes the pair scan and offers "Choose the next task", keeping the first
 * attempt as history. An open attempt (a queued replacement) stays the focus, an activated
 * project stays activated, a dependency added after the preview still refuses the start, and
 * reading the checklist creates nothing. Real PostgreSQL with RLS and Keycloak.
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
async function codingRun(taskId: string, projectId: string, state: 'failed' | 'queued') {
  const ended = state === 'failed';
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason)
       VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x',$7,'{}',ARRAY['workspace_read','workspace_write'],$8,'{}',$9,
               CASE WHEN $10 THEN now() END, CASE WHEN $10 THEN 'failed' END, CASE WHEN $10 THEN 'model timed out' END)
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
  tenant = await createTenant(alice, 'first-run-after-cancel');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'first-run-after-cancel-other') };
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

describe('the only attempted task was cancelled (ADR-0108)', () => {
  it('with another ready task: the scan resumes on it and the first run stays as history', async () => {
    const { project, repo } = await projectWithRepo('next-ready');
    const first = await task(project, 'Rewrite the parser', repo);
    const next = await task(project, 'Fix the footer', repo);
    await runTo(next, 'ready');
    await runTo(first, 'ready', 'running', 'failed');
    const run = await codingRun(first, project, 'failed');

    // While the failed attempt is open, the checklist follows it: no scan.
    const open = await setup(project);
    expect(open).toMatchObject({ rescanning: false, focusTaskId: first, pairing: null });
    // ADR-0133: the failed task's next action is beside the failure; the run stays linked.
    expect(stepOf(open, 'inspect_result').nextAction).toMatchObject({ kind: 'retry_task' });
    expect(stepOf(open, 'inspect_result').links[0]).toMatchObject({ label: 'Inspect failed run' });

    await cancel(first);
    const before = await sideEffects();
    const s = await setup(project);
    expect(s).toMatchObject({
      rescanning: true,
      focusTaskId: null,
      activation: null,
      ready: true,
      firstCodingRun: {
        id: run,
        taskId: first,
        taskTitle: 'Rewrite the parser',
        taskState: 'cancelled',
        state: 'failed',
      },
      pairing: { outcome: 'runnable', taskId: next, agentId: coder, complete: true },
    });
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'done',
      subject: { type: 'task', id: next },
    });
    expect(stepOf(s, 'run_preview')).toMatchObject({
      state: 'done',
      nextAction: {
        kind: 'start_run',
        permitted: true,
        target: { type: 'task', id: next, agentId: coder },
      },
    });
    const inspect = stepOf(s, 'inspect_result');
    expect(inspect).toMatchObject({
      state: 'todo',
      subject: { type: 'run', id: run },
      nextAction: {
        kind: 'choose_task',
        label: 'Choose the next task',
        permitted: true,
        target: { type: 'task', id: next, agentId: coder },
      },
    });
    expect(inspect.evidence).toContain(
      'Cody\'s first coding run on "Rewrite the parser" failed: model timed out, and the task was cancelled',
    );
    expect(inspect.links).toEqual([
      { label: 'First attempt', subject: { type: 'run', id: run } },
      { label: 'Cancelled task', subject: { type: 'task', id: first } },
    ]);
    expect(stepOf(s, 'review_decision').state).toBe('waiting');
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('waiting');
    // An auditor sees the same next task but cannot take it; reading created nothing.
    const audit = await setup(project, carol);
    expect(stepOf(audit, 'inspect_result').nextAction).toMatchObject({
      kind: 'choose_task',
      permitted: false,
    });
    expect(await sideEffects()).toEqual(before);
    // Another tenant cannot read the project.
    await bob.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, bh).expect(404);
    await bob.at(native.publicUrl).get(`/v1/projects/${project}/coding-setup`, h).expect(404);

    // A dependency added after the preview: the start re-checks and refuses, creating nothing.
    const gate = await task(project, 'Agree the footer copy', repo);
    await alice
      .post(
        `/v1/tasks/${next}/dependencies`,
        { dependsOnTaskId: gate, reason: 'needs the copy' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const held = await sideEffects();
    const r = await alice.post(`/v1/tasks/${next}/runs`, { agentId: coder }, h).expect(409);
    expect(r.body.detail).toContain('Agree the footer copy');
    expect(await sideEffects()).toEqual(held);
    const blocked = await setup(project);
    expect(blocked.pairing).toMatchObject({ outcome: 'blocked', taskId: next });
    expect(stepOf(blocked, 'run_preview').nextAction).toMatchObject({
      kind: 'prepare_task',
      target: { type: 'task', id: gate },
    });
    expect(stepOf(blocked, 'inspect_result').nextAction).toMatchObject({
      kind: 'choose_task',
      target: { type: 'project', id: project },
    });
  });

  it('with no ready task: the next action is to choose or create one', async () => {
    const { project, repo } = await projectWithRepo('next-none');
    const first = await task(project, 'Only task', repo);
    await runTo(first, 'ready', 'running', 'failed');
    const run = await codingRun(first, project, 'failed');
    await cancel(first);
    const before = await sideEffects();

    const s = await setup(project);
    expect(s).toMatchObject({
      rescanning: true,
      focusTaskId: null,
      ready: false,
      pairing: null,
      firstCodingRun: { id: run, taskState: 'cancelled' },
    });
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'todo',
      evidence: 'This project has no open tasks.',
      nextAction: { kind: 'create_task', target: { type: 'project', id: project } },
    });
    expect(stepOf(s, 'run_preview').state).toBe('waiting');
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'choose_task', target: { type: 'project', id: project } },
    });
    expect(stepOf(s, 'inspect_result').evidence).toContain(
      'Another task needs to be ready to run next.',
    );
    expect(await sideEffects()).toEqual(before);

    // A proposed task with the repository: move it to ready.
    const draft = await task(project, 'Proposed follow-up', repo);
    const t = await setup(project);
    expect(stepOf(t, 'ready_task').nextAction).toMatchObject({
      kind: 'prepare_task',
      target: { type: 'task', id: draft },
    });
  });

  it('a queued replacement stays the focus', async () => {
    const { project, repo } = await projectWithRepo('replacement');
    const first = await task(project, 'First try', repo);
    const second = await task(project, 'Second try', repo);
    await runTo(first, 'ready', 'running', 'failed');
    await codingRun(first, project, 'failed');
    await cancel(first);
    await runTo(second, 'ready', 'running');
    const queued = await codingRun(second, project, 'queued');

    const s = await setup(project);
    expect(s).toMatchObject({
      rescanning: false,
      focusTaskId: second,
      pairing: null,
      firstCodingRun: { taskId: first, taskState: 'cancelled' },
    });
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'done',
      subject: { type: 'task', id: second },
    });
    expect(stepOf(s, 'ready_task').evidence).toBe(
      '"Second try" was ready when its coding run started. The first attempt, on "First try", is cancelled.',
    );
    expect(stepOf(s, 'run_preview').subject).toEqual({ type: 'run', id: queued });
    expect(stepOf(s, 'inspect_result')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'inspect_run', target: { type: 'run', id: queued } },
    });
  });

  it('an activated project stays activated after a later attempt is cancelled', async () => {
    const { project, repo } = await projectWithRepo('activated');
    const done = await task(project, 'Shipped', repo);
    await runTo(done, 'ready', 'running', 'in_review', 'accepted');
    const x = (
      await db.su.query<{ id: string }>(
        `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
         VALUES ($1,$2,$3,'in_review','accepted','human',$4,'good',$5) RETURNING id`,
        [tenant, company, done, ids.alice, randomUUID()],
      )
    ).rows[0]!.id;
    const later = await task(project, 'Later work', repo);
    const another = await task(project, 'Ready work', repo);
    await runTo(another, 'ready');
    await runTo(later, 'ready', 'running', 'failed');
    await codingRun(later, project, 'failed');
    await cancel(later);

    const s = await setup(project);
    expect(s).toMatchObject({
      rescanning: false,
      focusTaskId: done,
      pairing: null,
      activation: { taskId: done, transitionId: x },
    });
    expect(stepOf(s, 'first_deliverable_accepted').state).toBe('done');
    expect(s.steps.some((x) => x.nextAction?.kind === 'choose_task')).toBe(false);
  });
});
