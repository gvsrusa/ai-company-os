import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  InvitationCreated,
  ProjectSpendLimit,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0098: the first-run checklist offers one concrete task and AI employee that the
 * authoritative run preview passes for, searched over a bounded set of ready tasks and
 * same-company employees, so a blocked dependency or an offline pool on the first path does not
 * make setup look stalled. When nothing can start it links to the control that resolves the
 * actual blocker, and the founder may check another task. Viewing the checklist creates no task,
 * run, intent or spend reservation; a start re-checks. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
type Setup = ReturnType<typeof CodingSetup.parse>;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const stepOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;
const setup = async (project: string, who = alice, query = '') =>
  CodingSetup.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup${query}`, h)
        .expect(200)
    ).body,
  );

async function companyWith(slug: string, routes: string[]) {
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  if (routes.some((r) => r.startsWith('openai-compatible:')))
    await alice
      .post(
        `/v1/companies/${company}/model-endpoints`,
        {
          alias: 'paid',
          baseUrl: 'http://127.0.0.1:9/paid/v1',
          pricePer1kPromptMicros: 1000,
          pricePer1kCompletionMicros: 1000,
        },
        h,
      )
      .expect(201);
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: routes,
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: Math.max(cur.maxCostMicros, 100_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  return company;
}

/** A project owning an application with a verified repository on an active GitHub connection. */
async function projectWithRepo(company: string, slug: string) {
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

async function coder(company: string, slug: string, extra: Record<string, unknown> = {}) {
  return (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug,
          name: slug.charAt(0).toUpperCase() + slug.slice(1),
          roleTitle: 'Engineer',
          instructions: 'Change the code.',
          allowedTools: ['workspace_read', 'workspace_write'],
          modelRoutes: ['ollama:qwen3:4b'],
          ...extra,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function task(project: string, title: string, repositoryId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(repositoryId ? { repositoryId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}
const ready = (taskId: string) =>
  db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [taskId]);
/** `taskId` waits for `on` (arranged: the API refuses to make a waiting task ready). */
const waitsFor = (taskId: string, on: string) =>
  db.su.query(
    `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
     SELECT tenant_id, company_id, $1, $2, 'needs the schema' FROM tasks WHERE id = $1`,
    [taskId, on],
  );
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM tasks WHERE tenant_id = $1) AS tasks,
              (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM task_dependencies WHERE tenant_id = $1) AS dependencies,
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
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'first-run-pairing');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'first-run-pairing-other') };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  ids.company = await companyWith('acme', ['ollama:qwen3:4b']);
  // An employee on a private pool that never connected, created first: offline.
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${ids.company}/worker-pools`, { name: 'Quiet box' }, h)
        .expect(201)
    ).body,
  );
  ids.pooled = await coder(ids.company, 'pooled', { workerPoolId: pool.id });
  ids.ada = await coder(ids.company, 'ada');
  ids.cody = await coder(ids.company, 'cody');

  const shop = await projectWithRepo(ids.company, 'storefront');
  ids.shop = shop.project;
  ids.shopRepo = shop.repo;
  // The first ready task waits for an open dependency; the second can run.
  ids.schema = await task(shop.project, 'Design the schema', shop.repo);
  ids.blockedTask = await task(shop.project, 'Build the orders API', shop.repo);
  await ready(ids.blockedTask);
  await waitsFor(ids.blockedTask, ids.schema);
  ids.runnable = await task(shop.project, 'Add a checkout note', shop.repo);
  await ready(ids.runnable);
  // Assigned to the offline employee first, then to cody: the assignee goes first when it passes.
  await db.su.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [
    ids.runnable,
    ids.pooled,
  ]);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('finding a runnable pair (ADR-0098)', () => {
  it('skips a dependency-blocked task and an offline pool to offer a pair that can start', async () => {
    const before = await sideEffects();
    const s = await setup(ids.shop!);
    expect(s.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: ids.runnable,
      agentId: ids.ada,
      repositoryId: ids.shopRepo,
      requestedTaskId: null,
      complete: true,
      alternatives: [{ id: ids.blockedTask, title: 'Build the orders API' }],
    });
    // Blocked task with the offline employee: both skipped after one preview; then the runnable
    // task with its (offline) assignee is skipped and the next employee passes.
    expect(s.pairing!.evaluated).toBe(2);
    expect(s.pairing!.candidates).toBe(6);
    expect(stepOf(s, 'coding_employee')).toMatchObject({
      state: 'done',
      subject: { type: 'agent', id: ids.ada },
    });
    expect(stepOf(s, 'ready_task')).toMatchObject({
      state: 'done',
      subject: { type: 'task', id: ids.runnable },
    });
    const preview = stepOf(s, 'run_preview');
    expect(preview).toMatchObject({
      state: 'done',
      nextAction: {
        kind: 'start_run',
        label: "Start Ada's coding run",
        permitted: true,
        target: { type: 'task', id: ids.runnable, agentId: ids.ada },
      },
    });
    expect(preview.evidence).toContain('Ada can start on "Add a checkout note" in acme/storefront');
    expect(preview.evidence).toContain('Checked 2 task and employee pairs');
    expect(s.ready).toBe(true);
    // Viewing setup is read-only.
    await setup(ids.shop!, dave);
    expect(await sideEffects()).toEqual(before);
  });

  it('prefers the assigned employee when that pairing passes', async () => {
    await db.su.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [
      ids.runnable,
      ids.cody,
    ]);
    const s = await setup(ids.shop!);
    expect(s.pairing).toMatchObject({ outcome: 'runnable', agentId: ids.cody });
    expect(stepOf(s, 'run_preview').nextAction?.target).toEqual({
      type: 'task',
      id: ids.runnable,
      agentId: ids.cody,
      // ADR-0114: the repository the start is checked against.
      repositoryId: ids.shopRepo,
    });
  });

  it('an auditor reads the same pair; every action names who may take it', async () => {
    const before = await sideEffects();
    const s = await setup(ids.shop!, carol);
    expect(s.pairing).toMatchObject({ taskId: ids.runnable, agentId: ids.cody });
    const start = stepOf(s, 'run_preview').nextAction!;
    expect(start).toMatchObject({ kind: 'start_run', permitted: false });
    expect(start.label).toBe("Owners, admins and members can: start cody's coding run");
    expect(s.steps.every((x) => !x.nextAction || !x.nextAction.permitted)).toBe(true);
    expect(await sideEffects()).toEqual(before);
  });

  it('a dependency added between preview and start: the start re-checks and refuses', async () => {
    const s = await setup(ids.shop!);
    expect(s.pairing?.taskId).toBe(ids.runnable);
    const v = (
      await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [
        ids.runnable,
      ])
    ).rows[0]!.version;
    expect(v).toBeGreaterThan(0);
    await alice
      .post(
        `/v1/tasks/${ids.runnable}/dependencies`,
        { dependsOnTaskId: ids.schema, reason: 'needs the schema too' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const r = await alice
      .post(`/v1/tasks/${ids.runnable}/runs`, { agentId: ids.cody }, h)
      .expect(409);
    expect(r.body.code).toBe('conflict');
    expect(r.body.detail).toContain('Design the schema');
    expect(
      (await db.su.query(`SELECT 1 FROM agent_runs WHERE task_id = $1`, [ids.runnable])).rowCount,
    ).toBe(0);
    // Now nothing can start: the checklist names the dependency and links to it.
    const after = await setup(ids.shop!);
    expect(after.pairing).toMatchObject({ outcome: 'blocked', complete: true });
    const step = stepOf(after, 'run_preview');
    expect(step.state).toBe('todo');
    expect(step.evidence).toContain('It waits for "Design the schema"');
    expect(step.nextAction).toMatchObject({
      kind: 'prepare_task',
      label: 'Open "Design the schema", which it waits for',
      target: { type: 'task', id: ids.schema },
    });
    expect(after.ready).toBe(false);
  });
});

describe('when nothing can start (ADR-0098)', () => {
  it('an exhausted project spend limit links to the limit, not to AI employees', async () => {
    const company = await companyWith('globex', ['openai-compatible:paid:m']);
    await coder(company, 'penny', { modelRoutes: ['openai-compatible:paid:m'] });
    const { project, repo } = await projectWithRepo(company, 'billing');
    const t = await task(project, 'Add invoice numbers', repo);
    await ready(t);
    const cur = ProjectSpendLimit.parse(
      (await alice.get(`/v1/projects/${project}/spend-limit`, h).expect(200)).body,
    );
    await alice
      .put(`/v1/projects/${project}/spend-limit`, { limitMicros: 0 }, ifm(cur.version))
      .expect(200);
    const s = await setup(project);
    expect(s.pairing).toMatchObject({ outcome: 'blocked', taskId: t, complete: true });
    const step = stepOf(s, 'run_preview');
    expect(step.evidence).toContain('hard spend limit');
    expect(step.nextAction).toEqual({
      kind: 'raise_spend_limit',
      label: 'Raise the project spend limit',
      permitted: true,
      target: { type: 'project', id: project },
    });
    // A member sees the blocker and who may lift it.
    const forDave = stepOf(await setup(project, dave), 'run_preview').nextAction!;
    expect(forDave).toMatchObject({ kind: 'raise_spend_limit', permitted: false });
    expect(forDave.label).toBe('Owners and admins can: raise the project spend limit');
  });

  it('a bounded search says it is incomplete, and the founder can check another task', async () => {
    const { project, repo } = await projectWithRepo(ids.company!, 'bulk');
    const gate = await task(project, 'Agree the API', repo);
    const waiting: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const id = await task(project, `Waiting task ${i}`, repo);
      await ready(id);
      await waitsFor(id, gate);
      waiting.push(id);
    }
    const last = await task(project, 'Runnable task 6', repo);
    await ready(last);
    const s = await setup(project);
    expect(s.pairing).toMatchObject({
      outcome: 'blocked',
      complete: false,
      candidates: 18,
      requestedTaskId: null,
    });
    // One preview per waiting task: the dependency rules the task out for every employee.
    expect(s.pairing!.evaluated).toBeLessThanOrEqual(8);
    expect(waiting).toContain(s.pairing!.taskId);
    expect(s.pairing!.alternatives.map((a) => a.id)).toContain(last);
    expect(stepOf(s, 'run_preview').evidence).toContain('choose another task to check it');
    expect(stepOf(s, 'run_preview').nextAction).toMatchObject({
      kind: 'prepare_task',
      target: { type: 'task', id: gate },
    });

    const chosen = await setup(project, alice, `?task=${last}`);
    expect(chosen.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: last,
      requestedTaskId: last,
      complete: true,
    });
    expect(stepOf(chosen, 'run_preview').nextAction).toMatchObject({
      kind: 'start_run',
      target: { type: 'task', id: last },
    });
    // A task that is not one of this project's open tasks with a repository, or bad input.
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${project}/coding-setup?task=${ids.runnable}`, h)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${project}/coding-setup?task=${randomUUID()}`, h)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${project}/coding-setup?task=nope`, h)
      .expect(400);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${project}/coding-setup?other=1`, h)
      .expect(400);
  });

  it('another tenant gets 404 for the project and for its tasks', async () => {
    await bob.at(native.publicUrl).get(`/v1/projects/${ids.shop}/coding-setup`, bh).expect(404);
    await bob
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.shop}/coding-setup?task=${ids.runnable}`, bh)
      .expect(404);
    await bob.at(native.publicUrl).get(`/v1/projects/${ids.shop}/coding-setup`, h).expect(404);
  });
});
