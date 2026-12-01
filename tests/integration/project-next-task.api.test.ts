import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  ExecutionPolicy,
  InvitationCreated,
  ProjectNextTask,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0182: a project's Next task. One compare-and-set choice per project, kept apart from the
 * task (its version and run authorization are untouched), shown with the task's actual readiness
 * (the runnable-work judgement), cleared in the same transaction as the task's acceptance or
 * cancellation. Two teammates racing, a close racing a choice, an authorized blocked task, an
 * auditor, and tasks of a sibling project or another tenant. Choosing dispatches nothing. Real
 * PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const read = async (project: string, who = alice) =>
  ProjectNextTask.parse(
    (await who.at(native.publicUrl).get(`/v1/projects/${project}/next-task`, h).expect(200)).body,
  );
const choose = (project: string, taskId: string | null, v: number, who = alice) =>
  who.at(native.publicUrl).put(`/v1/projects/${project}/next-task`, { taskId }, ifm(v));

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
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT string_agg(id || ':' || state || ':' || task_version, ',' ORDER BY id) FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM pool_jobs WHERE tenant_id = $1) AS jobs,
              (SELECT string_agg(id || ':' || version || ':' || state, ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0];
/** A superuser transaction with the tenant context the close trigger's definer reads. */
async function suTx<T>(fn: (c: pg.Client) => Promise<T>) {
  const c = new pg.Client({ connectionString: db.superUrl });
  await c.connect();
  await c.query('BEGIN');
  await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
  return { c, value: await fn(c) };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'next-task');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'next-task-other') };
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  ids.company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${ids.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${ids.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:4b'],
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
  ids.project = (
    await alice
      .post(`/v1/companies/${ids.company}/projects`, { slug: 'web', name: 'Web' }, h)
      .expect(201)
  ).body.id as string;
  ids.sibling = (
    await alice
      .post(`/v1/companies/${ids.company}/projects`, { slug: 'ops', name: 'Ops' }, h)
      .expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${ids.company}/products`, { slug: 'web', name: 'Web' }, h)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${ids.company}/applications`,
        { slug: 'web', name: 'Web app', productId: product, owningProjectId: ids.project },
        h,
      )
      .expect(201)
  ).body.id as string;
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
      [tenant, ids.company, ids.alice],
    )
  ).rows[0]!.id;
  ids.repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: 'https://github.com/acme/web' }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [ids.repo, conn],
  );
  // Sam can change code on the platform worker; Otto's pool never connected.
  const agent = (slug: string, extra: Record<string, unknown> = {}) =>
    alice
      .post(
        `/v1/companies/${ids.company}/agents`,
        {
          slug,
          name: slug.charAt(0).toUpperCase() + slug.slice(1),
          roleTitle: 'Engineer',
          instructions: 'Change the code. /no_think',
          allowedTools: ['workspace_read', 'workspace_write'],
          modelRoutes: ['ollama:qwen3:4b'],
          ...extra,
        },
        h,
      )
      .expect(201)
      .then((r) => r.body.id as string);
  ids.sam = await agent('sam');
  const quiet = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${ids.company}/worker-pools`, { name: 'Quiet box' }, h)
        .expect(201)
    ).body,
  );
  ids.otto = await agent('otto', { workerPoolId: quiet.id });

  ids.login = await task(ids.project, 'Build the login page', ids.repo);
  await ready(ids.login);
  ids.schema = await task(ids.project, 'Agree the schema', ids.repo);
  ids.search = await task(ids.project, 'Fix the search box', ids.repo);
  await ready(ids.search);
  ids.post = await task(ids.project, 'Write the launch post');
  ids.footer = await task(ids.project, 'Fix the footer', ids.repo);
  await ready(ids.footer);
  ids.header = await task(ids.project, 'Fix the header', ids.repo);
  await ready(ids.header);
  ids.siblingTask = await task(ids.sibling, 'Rotate the keys');
  // "Fix the search box" waits for the schema and holds Otto's run authorization.
  await db.su.query(
    `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
     SELECT tenant_id, company_id, $1, $2, 'needs the schema' FROM tasks WHERE id = $1`,
    [ids.search, ids.schema],
  );
  await db.su.query(
    `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
     SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
    [ids.search, ids.otto, ids.alice],
  );
  const other = (
    await bob
      .post(`/v1/tenants/${bh['X-Tenant-Id']}/companies`, { slug: 'beta', name: 'Beta' })
      .expect(201)
  ).body.id as string;
  const otherProject = (
    await bob
      .post(`/v1/companies/${other}/projects`, { slug: 'beta', name: 'Beta' }, bh)
      .expect(201)
  ).body.id as string;
  ids.foreignTask = Task.parse(
    (await bob.post(`/v1/projects/${otherProject}/tasks`, { title: 'Theirs' }, bh).expect(201))
      .body,
  ).id;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('a project Next task (ADR-0182)', () => {
  it('none chosen yet; choosing shows the runnable employee and dispatches nothing', async () => {
    const empty = await read(ids.project!);
    expect(empty).toMatchObject({
      version: 0,
      task: null,
      updatedBy: null,
      clearedBy: null,
      readiness: null,
      choosePermitted: true,
    });
    const before = await sideEffects();
    const r = await choose(ids.project!, ids.login!, 0).expect(200);
    expect(r.header.etag).toBe('"1"');
    const chosen = ProjectNextTask.parse(r.body);
    expect(chosen).toMatchObject({
      version: 1,
      task: { id: ids.login, title: 'Build the login page', state: 'ready' },
      updatedBy: { id: ids.alice, name: 'you' },
      readiness: {
        kind: 'runnable',
        match: {
          task: { id: ids.login },
          agent: { id: ids.sam, name: 'Sam' },
          repository: { id: ids.repo, name: 'acme/web' },
          workerPool: null,
          startPermitted: true,
          startLabel: "Open Sam's run preview",
        },
        best: null,
      },
    });
    // The task itself (its version), runs, authorizations, holds and pool jobs are untouched.
    expect(await sideEffects()).toEqual(before);
  });

  it('a stale or missing version is refused; replacing needs the current one', async () => {
    const cur = await read(ids.project!);
    await choose(ids.project!, ids.footer!, 0).expect(412);
    await choose(ids.project!, ids.footer!, cur.version + 1).expect(412);
    await alice
      .at(native.publicUrl)
      .put(`/v1/projects/${ids.project}/next-task`, { taskId: ids.footer }, h)
      .expect(428);
    await alice
      .at(native.publicUrl)
      .put(`/v1/projects/${ids.project}/next-task`, { taskId: ids.footer, extra: 1 }, ifm(1))
      .expect(400);
    expect((await read(ids.project!)).task?.id).toBe(ids.login);
  });

  it('two teammates choosing at once: exactly one wins, the other is told it changed', async () => {
    const cur = await read(ids.project!);
    const [a, d] = await Promise.all([
      choose(ids.project!, ids.footer!, cur.version),
      choose(ids.project!, ids.header!, cur.version, dave),
    ]);
    expect([a.status, d.status].sort()).toEqual([200, 412]);
    const winner = a.status === 200 ? ids.footer : ids.header;
    const after = await read(ids.project!);
    expect(after).toMatchObject({ version: cur.version + 1, task: { id: winner } });
    expect((a.status === 412 ? a : d).body.code).toBe('precondition_failed');
    // The first choice of a project races the same way.
    const [x, y] = await Promise.all([
      choose(ids.sibling!, ids.siblingTask!, 0),
      choose(ids.sibling!, ids.siblingTask!, 0, dave),
    ]);
    expect([x.status, y.status].sort()).toEqual([200, 412]);
  });

  it('an authorized blocked task keeps its start rules; a blocked one names its blocker', async () => {
    const before = await sideEffects();
    const cur = await read(ids.project!);
    const auth = ProjectNextTask.parse(
      (await choose(ids.project!, ids.search!, cur.version).expect(200)).body,
    );
    expect(auth.readiness).toMatchObject({ kind: 'authorized', match: null, best: null });
    // The authorization is still active for the same task version; nothing started.
    expect(await sideEffects()).toEqual(before);
    // A task that is not ready: the preview's own blocker and its remedy.
    const blocked = ProjectNextTask.parse(
      (await choose(ids.project!, ids.schema!, auth.version).expect(200)).body,
    );
    expect(blocked.readiness).toMatchObject({
      kind: 'blocked',
      best: {
        task: { id: ids.schema },
        blockers: [expect.objectContaining({ code: 'task_not_ready' })],
        remedy: { kind: 'prepare_task', target: { type: 'task', id: ids.schema } },
      },
    });
    // A task without a repository is not a coding task: no preview is offered.
    const post = ProjectNextTask.parse(
      (await choose(ids.project!, ids.post!, blocked.version).expect(200)).body,
    );
    expect(post.readiness).toMatchObject({ kind: 'not_coding', match: null, best: null });
    expect(await sideEffects()).toEqual(before);
  });

  it('an auditor reads the choice without a start and cannot choose', async () => {
    const seen = await read(ids.project!, carol);
    expect(seen).toMatchObject({
      choosePermitted: false,
      chooseLabel: 'Owners, admins and members can choose the next task',
    });
    const cur = await read(ids.project!);
    await choose(ids.project!, ids.login!, cur.version).expect(200);
    const audit = await read(ids.project!, carol);
    expect(audit.readiness?.match).toMatchObject({
      startPermitted: false,
      startLabel: 'Owners, admins and members can start a run',
    });
    expect(
      (await choose(ids.project!, ids.footer!, audit.version, carol).expect(403)).body.code,
    ).toBe('forbidden');
    expect((await read(ids.project!)).task?.id).toBe(ids.login);
  });

  it('a task of a sibling project or another tenant is refused; another tenant sees nothing', async () => {
    const cur = await read(ids.project!);
    for (const t of [ids.siblingTask!, ids.foreignTask!])
      expect((await choose(ids.project!, t, cur.version).expect(404)).body.code).toBe('not_found');
    await bob.at(native.publicUrl).get(`/v1/projects/${ids.project}/next-task`, bh).expect(404);
    await bob
      .at(native.publicUrl)
      .put(
        `/v1/projects/${ids.project}/next-task`,
        { taskId: ids.foreignTask },
        {
          ...bh,
          'If-Match': `"${cur.version}"`,
        },
      )
      .expect(404);
    const r = await bob.at(native.publicUrl).get(`/v1/projects/${ids.project}/next-task`, h);
    expect([403, 404]).toContain(r.status);
    // The database refuses a cross-project reference even without the API.
    await expect(
      db.su.query(`UPDATE project_next_tasks SET task_id = $2 WHERE project_id = $1`, [
        ids.project,
        ids.siblingTask,
      ]),
    ).rejects.toThrow(/foreign key/);
    expect((await read(ids.project!)).version).toBe(cur.version);
  });

  it('acceptance or cancellation clears the choice in the same transaction', async () => {
    let cur = await read(ids.project!);
    if (cur.task?.id !== ids.login)
      cur = ProjectNextTask.parse(
        (await choose(ids.project!, ids.login!, cur.version).expect(200)).body,
      );
    // Accepted: inside the accepting transaction the choice is already cleared.
    const { c } = await suTx(async (c) => {
      for (const st of ['running', 'in_review', 'accepted'])
        await c.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [ids.login, st]);
      return null;
    });
    const inside = await c.query(
      `SELECT task_id, cleared_state FROM project_next_tasks WHERE project_id = $1`,
      [ids.project],
    );
    expect(inside.rows).toEqual([{ task_id: null, cleared_state: 'accepted' }]);
    await c.query('COMMIT');
    await c.end();
    expect(await read(ids.project!)).toMatchObject({
      version: cur.version + 1,
      task: null,
      clearedBy: 'accepted',
      readiness: null,
    });
    // A closed task cannot be chosen.
    expect((await choose(ids.project!, ids.login!, cur.version + 1).expect(409)).body.code).toBe(
      'next_task_unavailable',
    );
    // Cancelled through the API.
    const v = (await read(ids.project!)).version;
    await choose(ids.project!, ids.header!, v).expect(200);
    const t = Task.parse((await alice.get(`/v1/tasks/${ids.header}`, h).expect(200)).body.task);
    await alice
      .post(
        `/v1/tasks/${ids.header}/transitions`,
        { to: 'cancelled', reason: 'Not needed' },
        { ...h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    expect(await read(ids.project!)).toMatchObject({ task: null, clearedBy: 'cancelled' });
    // Clearing by hand.
    const w = (await read(ids.project!)).version;
    await choose(ids.project!, ids.footer!, w).expect(200);
    expect(
      ProjectNextTask.parse((await choose(ids.project!, null, w + 1).expect(200)).body),
    ).toMatchObject({ task: null, clearedBy: null, version: w + 2 });
  });

  it('a cancellation racing a choice: the choice waits, then is refused', async () => {
    const v = (await read(ids.project!)).version;
    // The cancellation holds the task row; the choice's share lock waits for it.
    const { c } = await suTx(async (c) =>
      c.query(`UPDATE tasks SET state = 'cancelled' WHERE id = $1`, [ids.footer]),
    );
    const pending = choose(ids.project!, ids.footer!, v);
    await new Promise((r) => setTimeout(r, 300));
    await c.query('COMMIT');
    await c.end();
    expect((await pending).status).toBe(409);
    expect(await read(ids.project!)).toMatchObject({ version: v, task: null });

    // The other order: the choice commits first; a cancellation then clears it.
    ids.late = await task(ids.project!, 'Fix the favicon', ids.repo);
    await ready(ids.late);
    const t = Task.parse((await alice.get(`/v1/tasks/${ids.late}`, h).expect(200)).body.task);
    const [chosen, cancel] = await Promise.all([
      choose(ids.project!, ids.late, v),
      alice.post(
        `/v1/tasks/${ids.late}/transitions`,
        { to: 'cancelled', reason: 'Dropped' },
        { ...h, 'If-Match': `"${t.version}"` },
      ),
    ]);
    expect(cancel.status).toBe(200);
    expect([200, 409]).toContain(chosen.status);
    // Whichever committed first, the choice never names a cancelled task.
    expect((await read(ids.project!)).task).toBeNull();
  });
});
