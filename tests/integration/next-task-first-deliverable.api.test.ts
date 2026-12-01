import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  CodingSetup,
  ExecutionPolicy,
  FirstDeliverableResume,
  InvitationCreated,
  ProjectNextTask,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0187: the chosen Next task carried through first-deliverable setup. Home and the project
 * checklist follow a later-created chosen task while an older one is runnable; an explicit
 * `?task=` and "look for other work" (`?scan=all`) take precedence; a blocked choice shows its
 * blocker; a delivery attempt underway keeps its review. "Check more employees" finds the only
 * eligible employee beyond the first scan page, bound to the reader, project, chosen task and
 * choice version, racing a teammate's change, a worker coming online and an acceptance. Reading
 * or continuing creates no run, authorization or hold. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const q = (o: Record<string, string | undefined>) => {
  const s = new URLSearchParams(
    Object.entries(o).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])),
  ).toString();
  return s ? `?${s}` : '';
};
const setup = async (project: string, o: Record<string, string | undefined> = {}, who = alice) =>
  CodingSetup.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup${q(o)}`, h)
        .expect(200)
    ).body,
  );
const next = async (project: string, cursor?: string, who = alice) =>
  ProjectNextTask.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/next-task${q({ cursor })}`, h)
        .expect(200)
    ).body,
  );
const home = async (project: string) =>
  FirstDeliverableResume.parse(
    (
      await alice
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/first-deliverable?project=${project}`, h)
        .expect(200)
    ).body,
  );
const choose = async (project: string, taskId: string | null, who = alice) => {
  const cur = await next(project);
  return ProjectNextTask.parse(
    (
      await who
        .at(native.publicUrl)
        .put(`/v1/projects/${project}/next-task`, { taskId }, ifm(cur.version))
        .expect(200)
    ).body,
  );
};
const ready = (taskId: string) =>
  db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [taskId]);
const preview = (s: ReturnType<typeof CodingSetup.parse>) =>
  s.steps.find((x) => x.key === 'run_preview');
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM pool_jobs WHERE tenant_id = $1) AS jobs,
              (SELECT string_agg(id || ':' || version || ':' || state, ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS versions`,
      [tenant],
    )
  ).rows[0];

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
const agent = (company: string, slug: string, extra: Record<string, unknown> = {}) =>
  alice
    .post(
      `/v1/companies/${company}/agents`,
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

async function companyWith(slug: string) {
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)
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
        { slug, name: `${slug} app`, productId: product, owningProjectId: project },
        h,
      )
      .expect(201)
  ).body.id as string;
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github',$3,'env:T_X_GH','active',$4,'acme-bot',now()) RETURNING id`,
      [tenant, company, `${slug} GitHub`, ids.alice],
    )
  ).rows[0]!.id;
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${slug}` }, h)
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
    [repo, conn],
  );
  return { project, repo };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'next-task-setup');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'next-task-setup-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  // "web": Sam can change code on the platform worker. The older ready task is runnable.
  ids.company = await companyWith('acme');
  ids.sam = await agent(ids.company, 'sam');
  const web = await projectWithRepo(ids.company, 'web');
  ids.project = web.project;
  ids.repo = web.repo;
  ids.login = await task(ids.project, 'Build the login page', ids.repo);
  await ready(ids.login);
  ids.schema = await task(ids.project, 'Agree the schema', ids.repo);
  ids.post = await task(ids.project, 'Write the launch post');
  ids.footer = await task(ids.project, 'Fix the footer', ids.repo);
  await ready(ids.footer);

  // "deep": eight employees on private pools that never connected, then Zed on the platform
  // worker: the only eligible employee is the ninth, beyond the first page of eight previews.
  ids.deepCompany = await companyWith('deep');
  for (const name of ['Ada box', 'Crew box']) {
    const p = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${ids.deepCompany}/worker-pools`, { name }, h).expect(201))
        .body,
    );
    ids[name] = p.id;
    tokens[name] = p.token!;
  }
  ids.ada = await agent(ids.deepCompany, 'ada', { workerPoolId: ids['Ada box'] });
  for (const slug of ['bea', 'cyd', 'dot', 'eli', 'fay', 'gus', 'hal'])
    await agent(ids.deepCompany, slug, { workerPoolId: ids['Crew box'] });
  ids.zed = await agent(ids.deepCompany, 'zed');
  const deep = await projectWithRepo(ids.deepCompany, 'deep');
  ids.deep = deep.project;
  ids.deepOlder = await task(ids.deep, 'Tidy the readme', deep.repo);
  ids.deepTask = await task(ids.deep, 'Ship the importer', deep.repo);
  await ready(ids.deepTask);
  ids.deepOther = await task(ids.deep, 'Ship the exporter', deep.repo);
  await ready(ids.deepOther);

  // "live": a first deliverable already delivering: Sam's coding run succeeded, in review.
  const live = await projectWithRepo(ids.company, 'live');
  ids.live = live.project;
  ids.liveTask = await task(ids.live, 'Add the pricing page', live.repo);
  ids.liveLater = await task(ids.live, 'Add the about page', live.repo);
  await ready(ids.liveLater);
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [ids.liveTask, s]);
  ids.liveRun = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}',ARRAY['workspace_write'],$8,'{}','succeeded',now(),'completed_unverified') RETURNING id`,
      [
        tenant,
        ids.company,
        ids.live,
        ids.liveTask,
        ids.sam,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
}, 240_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('the chosen Next task carried through first-deliverable setup (ADR-0187)', () => {
  it('Home and the checklist follow a later-created choice while an older task is runnable', async () => {
    const before = await sideEffects();
    // No choice: the scan finds the older ready task.
    const plain = await setup(ids.project!);
    expect(plain.nextTask).toBeNull();
    expect(plain.pairing).toMatchObject({ outcome: 'runnable', taskId: ids.login });

    await choose(ids.project!, ids.footer!);
    const s = await setup(ids.project!);
    expect(s.nextTask).toMatchObject({
      taskId: ids.footer,
      title: 'Fix the footer',
      followed: true,
      notFollowed: null,
    });
    expect(s.repositoryBasis).toMatchObject({ source: 'next_task', taskId: ids.footer });
    expect(s.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: ids.footer,
      agentId: ids.sam,
      requestedTaskId: null,
    });
    expect(preview(s)).toMatchObject({
      state: 'done',
      nextAction: { kind: 'start_run', target: { type: 'task', id: ids.footer } },
    });
    // Home reads the same checklist: the same task, the same start.
    const r = await home(ids.project!);
    expect(r.selected?.nextTask).toMatchObject({ taskId: ids.footer, followed: true });
    expect(r.selected?.actionStep).toMatchObject({
      key: 'run_preview',
      nextAction: { kind: 'start_run', target: { id: ids.footer, agentId: ids.sam } },
    });

    // An explicit task to check takes precedence; so does looking for other work.
    const asked = await setup(ids.project!, { task: ids.login });
    expect(asked.nextTask).toMatchObject({ followed: false, notFollowed: 'requested' });
    expect(asked.pairing).toMatchObject({ taskId: ids.login, requestedTaskId: ids.login });
    const other = await setup(ids.project!, { scan: 'all' });
    expect(other.nextTask).toMatchObject({ followed: false, notFollowed: 'other_work' });
    expect(other.pairing).toMatchObject({ outcome: 'runnable', taskId: ids.login });
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.project}/coding-setup?scan=some`, h)
      .expect(400);

    // A chosen task naming no repository of the project cannot be previewed: the scan runs.
    await choose(ids.project!, ids.post!);
    const nc = await setup(ids.project!);
    expect(nc.nextTask).toMatchObject({ taskId: ids.post, notFollowed: 'not_coding' });
    expect(nc.pairing?.taskId).toBe(ids.login);
    expect(await sideEffects()).toEqual(before);
  });

  it('a blocked choice shows its blocker and offers to look for other work', async () => {
    await choose(ids.project!, ids.schema!);
    const s = await setup(ids.project!);
    expect(s.nextTask).toMatchObject({ taskId: ids.schema, followed: true });
    expect(s.pairing).toMatchObject({ outcome: 'blocked', taskId: ids.schema });
    const p = preview(s);
    expect(p?.state).toBe('todo');
    expect(p?.evidence).toMatch(/Next task; look for other work/);
    expect(s.steps.find((x) => x.key === 'ready_task')).toMatchObject({
      state: 'todo',
      subject: { type: 'task', id: ids.schema },
      nextAction: { kind: 'prepare_task' },
    });
    // Home names the same blocked task, not the runnable older one.
    const r = await home(ids.project!);
    expect(r.selected?.nextTask).toMatchObject({ taskId: ids.schema, followed: true });
    expect(r.selected?.next?.subject).toMatchObject({ id: ids.schema });
    // Looking for other work finds the runnable one.
    expect((await setup(ids.project!, { scan: 'all' })).pairing?.taskId).toBe(ids.login);
    // The Next task panel shows the same blocker.
    expect((await next(ids.project!)).readiness).toMatchObject({
      kind: 'blocked',
      best: { blockers: [expect.objectContaining({ code: 'task_not_ready' })] },
      cursor: null,
    });
  });

  it('an already-running first deliverable keeps its review; the choice waits', async () => {
    await choose(ids.live!, ids.liveLater!);
    const s = await setup(ids.live!);
    expect(s.nextTask).toMatchObject({
      taskId: ids.liveLater,
      followed: false,
      notFollowed: 'delivery',
    });
    expect(s.repositoryBasis).toMatchObject({ source: 'run', taskId: ids.liveTask });
    expect(preview(s)?.subject).toMatchObject({ type: 'run', id: ids.liveRun });
    expect(s.steps.find((x) => x.key === 'review_decision')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'review_task', target: { type: 'task', id: ids.liveTask } },
    });
    const r = await home(ids.live!);
    expect(r.selected).toMatchObject({
      delivering: true,
      nextTask: { notFollowed: 'delivery' },
      actionStep: { key: 'review_decision', nextAction: { kind: 'review_task' } },
    });
  });

  it('Check more employees finds the only eligible one beyond the first page', async () => {
    const before = await sideEffects();
    const chosen = await choose(ids.deep!, ids.deepTask!);
    const one = chosen.readiness;
    expect(one).toMatchObject({
      kind: 'blocked',
      judged: 8,
      candidates: 9,
      complete: false,
      continued: false,
      best: { blockers: [expect.objectContaining({ code: 'pool_offline' })] },
    });
    expect(one?.cursor).toEqual(expect.any(String));
    // The cursor is this reader's, for this project: a teammate, another project, another
    // tenant or an altered cursor is refused.
    for (const [who, project] of [
      [dave, ids.deep!],
      [alice, ids.project!],
    ] as const)
      expect(
        (
          await who
            .at(native.publicUrl)
            .get(`/v1/projects/${project}/next-task?cursor=${encodeURIComponent(one!.cursor!)}`, h)
            .expect(400)
        ).body.code,
      ).toBe('invalid_cursor');
    await bob
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=${encodeURIComponent(one!.cursor!)}`, bh)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=${one!.cursor!}x`, h)
      .expect(400);
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=`, h)
      .expect(400);

    const two = await next(ids.deep!, one!.cursor!);
    expect(two.readiness).toMatchObject({
      kind: 'runnable',
      match: { task: { id: ids.deepTask }, agent: { id: ids.zed, name: 'Zed' }, workerPool: null },
      continued: true,
      restarted: false,
      recovered: [],
      complete: true,
      cursor: null,
    });

    // The checklist follows the same choice and continues the same way.
    const s1 = await setup(ids.deep!);
    expect(s1.nextTask).toMatchObject({ taskId: ids.deepTask, followed: true });
    expect(s1.pairing).toMatchObject({
      outcome: 'blocked',
      taskId: ids.deepTask,
      candidates: 9,
      complete: false,
    });
    const s2 = await setup(ids.deep!, { cursor: s1.pairing!.cursor! });
    expect(s2.pairing).toMatchObject({
      outcome: 'runnable',
      taskId: ids.deepTask,
      agentId: ids.zed,
      continued: true,
      restarted: false,
    });
    // Bound to the reader too; a cursor of the following scan restarts a scan for other work.
    expect(
      (
        await dave
          .at(native.publicUrl)
          .get(
            `/v1/projects/${ids.deep}/coding-setup?cursor=${encodeURIComponent(s1.pairing!.cursor!)}`,
            h,
          )
          .expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    const elsewhere = await setup(ids.deep!, { cursor: s1.pairing!.cursor!, scan: 'all' });
    expect(elsewhere.pairing).toMatchObject({ continued: false, restarted: true });
    // Reading and continuing started, authorized and reserved nothing.
    expect(await sideEffects()).toEqual(before);
  });

  it('a teammate changing the choice between pages restarts the check on the new choice', async () => {
    const one = (await next(ids.deep!)).readiness;
    const s1 = await setup(ids.deep!);
    expect(one?.cursor).toEqual(expect.any(String));
    await choose(ids.deep!, ids.deepOther!, dave);
    const two = await next(ids.deep!, one!.cursor!);
    expect(two.task?.id).toBe(ids.deepOther);
    expect(two.readiness).toMatchObject({
      kind: 'blocked',
      best: { task: { id: ids.deepOther } },
      continued: false,
      restarted: true,
      judged: 8,
    });
    const s2 = await setup(ids.deep!, { cursor: s1.pairing!.cursor! });
    expect(s2.pairing).toMatchObject({
      taskId: ids.deepOther,
      continued: false,
      restarted: true,
    });
    // Choosing it back is a new version: the old cursor still restarts.
    await choose(ids.deep!, ids.deepTask!, dave);
    expect((await next(ids.deep!, one!.cursor!)).readiness?.restarted).toBe(true);
  });

  it('an acceptance clearing the choice leaves nothing to continue', async () => {
    const one = (await next(ids.deep!)).readiness;
    const s1 = await setup(ids.deep!);
    expect(one?.cursor).toEqual(expect.any(String));
    expect(s1.pairing?.cursor).toEqual(expect.any(String));
    // Accepted in a transaction with the tenant context the close trigger's definer reads.
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      for (const st of ['running', 'in_review', 'accepted'])
        await c.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [ids.deepTask, st]);
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
    const two = await next(ids.deep!, one!.cursor!);
    expect(two).toMatchObject({ task: null, clearedBy: 'accepted', readiness: null });
    // An altered cursor is still refused, choice or not.
    await alice
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.deep}/next-task?cursor=${encodeURIComponent(`${one!.cursor!}x`)}`, h)
      .expect(400);
    // The checklist, no longer following, restarts its scan instead of refusing.
    const s2 = await setup(ids.deep!, { cursor: s1.pairing!.cursor! });
    expect(s2.nextTask).toBeNull();
    expect(s2.pairing).toMatchObject({ continued: false, restarted: true });
  });
  it('a worker coming online between pages is found on continuation', async () => {
    const before = await sideEffects();
    const one = (await choose(ids.deep!, ids.deepOther!)).readiness;
    expect(one).toMatchObject({ kind: 'blocked', complete: false });
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: PRIVATE_WORKER_VERSION })
      .set('Authorization', `Bearer ${tokens['Ada box']!}`)
      .expect(200);
    const two = await next(ids.deep!, one!.cursor!);
    expect(two.readiness).toMatchObject({
      kind: 'runnable',
      match: { agent: { id: ids.ada }, workerPool: { id: ids['Ada box'] } },
      continued: true,
      restarted: false,
      recovered: [{ id: ids.ada, name: 'Ada' }],
    });
    expect(await sideEffects()).toEqual(before);
  });
});
