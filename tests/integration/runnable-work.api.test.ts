import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  InvitationCreated,
  RunnableWork,
  Task,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0152: "Find runnable work" on the project Tasks tab, after the project's first deliverable
 * was accepted. The first-run pair scan and the authoritative run preview over the project's
 * ready coding tasks: a blocked pair first, the runnable one beyond the first page, found once;
 * a changed assignment restarts cleanly; a cursor has a scope of its own; the start re-checks
 * the task and the pool; an auditor reads the evidence without a start; reading starts, holds
 * and records nothing. Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
type Work = ReturnType<typeof RunnableWork.parse>;
const find = async (project: string, cursor?: string, who = alice) =>
  RunnableWork.parse(
    (
      await who
        .at(native.publicUrl)
        .get(
          `/v1/projects/${project}/runnable-work${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
          h,
        )
        .expect(200)
    ).body,
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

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

/** A project owning an application with verified repositories on an active GitHub connection. */
async function projectWithRepos(company: string, slug: string, n = 1) {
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
  const conn = (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
       VALUES ($1,$2,'github','Acme GitHub','env:T_X_GH','active',$3,'acme-bot',now()) RETURNING id`,
      [tenant, company, ids.alice],
    )
  ).rows[0]!.id;
  const repos: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const repo = (
      await alice
        .post(
          `/v1/applications/${app}/repositories`,
          { url: `https://github.com/acme/${slug}${i || ''}` },
          h,
        )
        .expect(201)
    ).body.id as string;
    await db.su.query(
      `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
      [repo, conn],
    );
    repos.push(repo);
  }
  return { project, repos };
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
          instructions: 'Change the code. /no_think',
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
const waitsFor = (taskId: string, on: string) =>
  db.su.query(
    `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
     SELECT tenant_id, company_id, $1, $2, 'needs the schema' FROM tasks WHERE id = $1`,
    [taskId, on],
  );
/** A person accepted `taskId` (project activation), as the review records it. */
async function accepted(taskId: string) {
  for (const st of ['ready', 'running', 'in_review', 'accepted'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, st]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     SELECT tenant_id, company_id, id, 'in_review', 'accepted', 'human', $2, 'Looks right', gen_random_uuid() FROM tasks WHERE id = $1`,
    [taskId, ids.alice],
  );
}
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

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'runnable-work');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'runnable-work-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;

  // "after": the first deliverable is accepted. Sam can run; Otto's pool never connected. Six
  // ready tasks wait for a gate; the seventh can run; an eighth is held by a run authorization.
  ids.company = await companyWith('after');
  ids.sam = await coder(ids.company, 'sam');
  const quiet = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${ids.company}/worker-pools`, { name: 'Quiet box' }, h)
        .expect(201)
    ).body,
  );
  ids.otto = await coder(ids.company, 'otto', { workerPoolId: quiet.id });
  const after = await projectWithRepos(ids.company, 'after', 2);
  ids.project = after.project;
  [ids.repo, ids.repo2] = after.repos as [string, string];
  ids.shipped = await task(after.project, 'Ship the login page', ids.repo);
  await accepted(ids.shipped);
  ids.gate = await task(after.project, 'Agree the API', ids.repo);
  for (let i = 1; i <= 6; i += 1) {
    const id = await task(after.project, `Waiting task ${i}`, ids.repo);
    await ready(id);
    await waitsFor(id, ids.gate);
  }
  ids.runnable = await task(after.project, 'Runnable task 7', ids.repo);
  await ready(ids.runnable);
  ids.authorized = await task(after.project, 'Authorized task', ids.repo);
  await ready(ids.authorized);
  await db.su.query(
    `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
     SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
    [ids.authorized, ids.sam, ids.alice],
  );
  // A ready task without a repository is not a coding task.
  await ready(await task(after.project, 'Write the launch post'));

  // "pooled": the only employee runs on a private pool that is online with a current worker.
  ids.pooledCompany = await companyWith('pooled');
  const box = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${ids.pooledCompany}/worker-pools`, { name: 'Build box' }, h)
        .expect(201)
    ).body,
  );
  ids.box = box.id;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: PRIVATE_WORKER_VERSION })
    .set('Authorization', `Bearer ${box.token!}`)
    .expect(200);
  ids.pia = await coder(ids.pooledCompany, 'pia', { workerPoolId: box.id });
  const pooled = await projectWithRepos(ids.pooledCompany, 'pooled');
  ids.pooledProject = pooled.project;
  ids.pooledTask = await task(pooled.project, 'Fix the build', pooled.repos[0]);
  await ready(ids.pooledTask);
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('find runnable work after the first deliverable (ADR-0152)', () => {
  it('a blocked page first, then the runnable pair beyond it, found exactly once', async () => {
    const setup = CodingSetup.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/projects/${ids.project}/coding-setup`, h)
          .expect(200)
      ).body,
    );
    expect(setup.activation?.taskId).toBe(ids.shipped);
    const before = await sideEffects();

    const pages: Work[] = [await find(ids.project!)];
    while (pages.at(-1)!.scan.cursor) {
      expect(pages.length).toBeLessThan(5);
      pages.push(await find(ids.project!, pages.at(-1)!.scan.cursor!));
    }
    expect(pages).toHaveLength(2);
    const [one, two] = pages as [Work, Work];
    const path = `/v1/projects/${ids.project}/runnable-work`;
    const original = RunnableWork.parse((await alice.get(path, h).expect(200)).body);
    expect(one).toEqual({ ...original, generatedAt: one.generatedAt });
    const continued = RunnableWork.parse(
      (await alice.get(`${path}?cursor=${encodeURIComponent(one.scan.cursor!)}`, h).expect(200))
        .body,
    );
    expect(two).toEqual({ ...continued, generatedAt: two.generatedAt });
    // Eight ready coding tasks; the authorized one is left out (it starts itself).
    expect(one.readyCodingTasks).toBe(8);
    expect(one.authorized).toEqual([{ id: ids.authorized, title: 'Authorized task' }]);
    expect(one).toMatchObject({
      outcome: 'blocked',
      match: null,
      emptyReason: null,
      scan: {
        candidates: 14,
        evaluated: 5,
        checked: 5,
        judged: 10,
        complete: false,
        continued: false,
        restarted: false,
      },
    });
    expect(one.best).toMatchObject({
      agent: { id: ids.sam, name: 'Sam' },
      repository: { id: ids.repo, name: 'acme/after' },
      blockers: [expect.objectContaining({ code: 'dependency_open' })],
      remedy: {
        kind: 'prepare_task',
        label: 'Open "Agree the API", which it waits for',
        permitted: true,
        target: { type: 'task', id: ids.gate },
      },
    });
    expect(one.best!.task.id).not.toBe(ids.runnable);

    // Page two continues: one more blocked task, then the runnable pair; page one's five
    // tasks are not previewed again.
    expect(two).toMatchObject({
      outcome: 'runnable',
      best: null,
      scan: {
        candidates: 14,
        evaluated: 2,
        checked: 7,
        judged: 13,
        complete: true,
        continued: true,
        restarted: false,
        cursor: null,
      },
    });
    expect(two.match).toMatchObject({
      task: { id: ids.runnable, title: 'Runnable task 7', version: expect.any(Number) },
      agent: { id: ids.sam, name: 'Sam' },
      repository: { id: ids.repo, name: 'acme/after' },
      workerPool: null,
      modelRoutes: ['ollama:qwen3:4b'],
      startPermitted: true,
      startLabel: "Open Sam's run preview",
    });
    expect(two.match!.effectiveTools).toContain('workspace_write');
    expect(pages.filter((p) => p.match?.task.id === ids.runnable)).toHaveLength(1);

    // An auditor reads the same evidence, without a start.
    const audit = await find(ids.project!, one.scan.cursor!, carol);
    expect(audit.match).toMatchObject({
      task: { id: ids.runnable },
      startPermitted: false,
      startLabel: 'Owners, admins and members can start a run',
    });
    const auditOne = await find(ids.project!, undefined, carol);
    expect(auditOne.best?.remedy).toMatchObject({ kind: 'prepare_task', permitted: false });
    await carol.post(`/v1/tasks/${ids.runnable}/runs`, { agentId: ids.sam }, h).expect(403);
    // Reading and continuing started, authorized, reserved and changed nothing.
    expect(await sideEffects()).toEqual(before);
  });

  it('an assignment changed between pages restarts the scan cleanly', async () => {
    const one = await find(ids.project!);
    expect(one.scan.cursor).toEqual(expect.any(String));
    // Otto (offline pool) is now the runnable task's assignee, so he goes first for it.
    await db.su.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [
      ids.runnable,
      ids.otto,
    ]);
    try {
      const fresh = await find(ids.project!, one.scan.cursor!);
      expect(fresh.scan).toMatchObject({
        continued: false,
        restarted: true,
        evaluated: 5,
        checked: 5,
        judged: 10,
        complete: false,
      });
      expect(fresh.outcome).toBe('blocked');
      const next = await find(ids.project!, fresh.scan.cursor!);
      // Otto's offline pool is judged, then Sam passes: the same task, found once.
      expect(next).toMatchObject({
        outcome: 'runnable',
        match: { task: { id: ids.runnable }, agent: { id: ids.sam } },
        scan: { evaluated: 3, checked: 8, continued: true, restarted: false, cursor: null },
      });
    } finally {
      await db.su.query(`UPDATE tasks SET assignee_agent_id = NULL WHERE id = $1`, [ids.runnable]);
    }
  });

  it('a cursor is bound to its tenant, project and scan', async () => {
    const one = await find(ids.project!);
    const cursor = one.scan.cursor!;
    const get = (path: string, who = alice, hh = h) =>
      (path.includes('/runnable-work') ? who.at(native.publicUrl) : who).get(path, hh);
    // The first-run checklist's scan is another scan: neither cursor fits the other.
    expect(
      (
        await get(
          `/v1/projects/${ids.project}/coding-setup?cursor=${encodeURIComponent(cursor)}`,
        ).expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    // Another project of the same tenant.
    expect(
      (
        await get(
          `/v1/projects/${ids.pooledProject}/runnable-work?cursor=${encodeURIComponent(cursor)}`,
        ).expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    // Altered or forged.
    const [payload, tag] = cursor.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), next: 13 }),
    ).toString('base64url');
    await get(
      `/v1/projects/${ids.project}/runnable-work?cursor=${encodeURIComponent(`${forged}.${tag}`)}`,
    ).expect(400);
    await get(`/v1/projects/${ids.project}/runnable-work?cursor=`).expect(400);
    await get(`/v1/projects/${ids.project}/runnable-work?other=1`).expect(400);
    // Another tenant: the project does not exist for it; a non-member is refused.
    await get(`/v1/projects/${ids.project}/runnable-work`, bob, bh).expect(404);
    const r = await get(`/v1/projects/${ids.project}/runnable-work`, bob, h);
    expect([403, 404]).toContain(r.status);
    expect(r.body.match).toBeUndefined();
    await get(`/v1/projects/${randomUUID()}/runnable-work`).expect(404);
  });

  it('the start re-checks: a task changed after it was found is refused', async () => {
    const pages: Work[] = [await find(ids.project!)];
    while (pages.at(-1)!.scan.cursor)
      pages.push(await find(ids.project!, pages.at(-1)!.scan.cursor!));
    const m = pages.at(-1)!.match!;
    expect(m.task.id).toBe(ids.runnable);
    // The task now names the project's other repository.
    await db.su.query(`UPDATE tasks SET repository_id = $2 WHERE id = $1`, [
      ids.runnable,
      ids.repo2,
    ]);
    try {
      const r = await alice
        .post(
          `/v1/tasks/${m.task.id}/runs`,
          { agentId: m.agent.id, expectedRepositoryId: m.repository.id },
          h,
        )
        .expect(412);
      expect(r.body.code).toEqual(expect.any(String));
      expect(
        (await db.su.query(`SELECT 1 FROM agent_runs WHERE tenant_id = $1`, [tenant])).rowCount,
      ).toBe(0);
    } finally {
      await db.su.query(`UPDATE tasks SET repository_id = $2 WHERE id = $1`, [
        ids.runnable,
        ids.repo,
      ]);
    }
  });

  it('the start re-checks: a pool revoked after the pair was found is refused', async () => {
    const found = await find(ids.pooledProject!);
    expect(found.match).toMatchObject({
      task: { id: ids.pooledTask },
      agent: { id: ids.pia },
      workerPool: { id: ids.box, name: 'Build box' },
    });
    await alice.post(`/v1/worker-pools/${ids.box}/revoke`, {}, h).expect(200);
    const r = await alice
      .post(
        `/v1/tasks/${ids.pooledTask}/runs`,
        { agentId: ids.pia, expectedRepositoryId: found.match!.repository.id },
        h,
      )
      .expect(409);
    expect(r.body.code).toEqual(expect.any(String));
    expect(
      (await db.su.query(`SELECT 1 FROM agent_runs WHERE tenant_id = $1`, [tenant])).rowCount,
    ).toBe(0);
    // Finding again names the blocker and its remedy; every pair was checked.
    const again = await find(ids.pooledProject!);
    expect(again).toMatchObject({
      outcome: 'blocked',
      match: null,
      scan: { complete: true, cursor: null, candidates: 1 },
      best: {
        blockers: [expect.objectContaining({ code: 'pool_revoked' })],
        remedy: { kind: 'configure_employee', target: { type: 'agent', id: ids.pia } },
      },
    });
  });

  it('says why there is nothing to scan', async () => {
    const company = await companyWith('empty');
    const { project } = await projectWithRepos(company, 'empty');
    expect(await find(project)).toMatchObject({
      outcome: 'none',
      emptyReason: 'no_ready_task',
      match: null,
      best: null,
      scan: { candidates: 0, complete: true, cursor: null },
    });
    const bare = (
      await alice.post(`/v1/companies/${company}/projects`, { slug: 'bare', name: 'Bare' }, h)
    ).body.id as string;
    expect((await find(bare)).emptyReason).toBe('no_repository');
    await ready(await task(project, 'Something to change', (await projectRepo(project))!));
    expect((await find(project)).emptyReason).toBe('no_coding_employee');
  });
});

/**
 * ADR-0182: a continuation relies on an employee skip only after revalidating it. "recover": Ada
 * and Ben run on private pools that never connected, Cal on the platform worker. Five ready
 * tasks wait for a gate; a sixth, Ben's, can run. Page one rules Ada and Ben out (their first
 * previews) and stops before Cal's pair on the sixth task.
 */
describe('a continuation revalidates the employees it skipped (ADR-0182)', () => {
  const r: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  const beat = (pool: string, version: string) =>
    api.anon
      .post('/v1/worker-pools/heartbeat', { version })
      .set('Authorization', `Bearer ${tokens[pool]!}`)
      .expect(200);
  beforeAll(async () => {
    r.company = await companyWith('recover');
    for (const name of ['Ada box', 'Ben box']) {
      const p = WorkerPoolIssued.parse(
        (await alice.post(`/v1/companies/${r.company}/worker-pools`, { name }, h).expect(201)).body,
      );
      r[name] = p.id;
      tokens[name] = p.token!;
    }
    r.ada = await coder(r.company, 'ada', { workerPoolId: r['Ada box'] });
    r.ben = await coder(r.company, 'ben', { workerPoolId: r['Ben box'] });
    r.cal = await coder(r.company, 'cal');
    const p = await projectWithRepos(r.company, 'recover');
    r.project = p.project;
    const gate = await task(p.project, 'Agree the schema', p.repos[0]);
    for (let i = 1; i <= 5; i += 1) {
      const id = await task(p.project, `Waits for the schema ${i}`, p.repos[0]);
      await ready(id);
      await waitsFor(id, gate);
    }
    r.bens = await task(p.project, 'Ben’s task', p.repos[0]);
    await ready(r.bens);
    await db.su.query(`UPDATE tasks SET assignee_agent_id = $2 WHERE id = $1`, [r.bens, r.ben]);
  }, 120_000);

  const firstPage = async () => {
    const one = await find(r.project!);
    // Ada and Ben are ruled out on their first previews; Cal judges the other three tasks.
    expect(one).toMatchObject({
      outcome: 'blocked',
      scan: {
        candidates: 18,
        evaluated: 5,
        checked: 5,
        judged: 17,
        complete: false,
        rechecked: 0,
        recovered: [],
      },
      best: {
        agent: { id: r.cal },
        blockers: [expect.objectContaining({ code: 'dependency_open' })],
      },
    });
    return one;
  };

  it('an unchanged offline pool keeps its skip: Cal is found on Ben’s task', async () => {
    const before = await sideEffects();
    const one = await firstPage();
    // The cursor is this project's: another project of the tenant refuses it.
    const refused = await alice
      .at(native.publicUrl)
      .get(
        `/v1/projects/${ids.project}/runnable-work?cursor=${encodeURIComponent(one.scan.cursor!)}`,
        h,
      )
      .expect(400);
    expect(refused.body.code).toBe('invalid_cursor');
    const two = await find(r.project!, one.scan.cursor!);
    expect(two).toMatchObject({
      outcome: 'runnable',
      match: { task: { id: r.bens }, agent: { id: r.cal } },
      scan: {
        continued: true,
        restarted: false,
        rechecked: 2,
        recovered: [],
        // The two rechecks are charged to the preview bound; only Cal's pair is a new check.
        evaluated: 3,
        checked: 6,
        complete: true,
        cursor: null,
      },
    });
    expect(await sideEffects()).toEqual(before);
  });

  it('an unrelated heartbeat with unchanged eligibility changes nothing', async () => {
    const one = await firstPage();
    // Ada's pool reports in, but with a worker too old to run anything: still ruled out.
    await beat('Ada box', PRIVATE_WORKER_VERSION.replace(/\/.*$/, '/0.1.0'));
    const two = await find(r.project!, one.scan.cursor!);
    expect(two).toMatchObject({
      outcome: 'runnable',
      match: { task: { id: r.bens }, agent: { id: r.cal } },
      scan: { continued: true, restarted: false, rechecked: 2, recovered: [] },
    });
  });

  it('a changed policy restarts the scan', async () => {
    const one = await firstPage();
    const cur = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${r.company}/execution-policy`, h).expect(200)).body,
    );
    const { version, ...rest } = cur;
    await alice
      .put(
        `/v1/companies/${r.company}/execution-policy`,
        {
          allowedTools: rest.allowedTools,
          allowedModelRoutes: rest.allowedModelRoutes,
          maxSteps: rest.maxSteps + 1,
          maxToolCalls: rest.maxToolCalls,
          maxTotalTokens: rest.maxTotalTokens,
          maxDurationSeconds: rest.maxDurationSeconds,
          maxCostMicros: rest.maxCostMicros,
          routing: rest.routing,
          sandboxNetwork: rest.sandboxNetwork,
        },
        ifm(version),
      )
      .expect(200);
    const fresh = await find(r.project!, one.scan.cursor!);
    expect(fresh.scan).toMatchObject({
      continued: false,
      restarted: true,
      rechecked: 0,
      evaluated: 5,
      checked: 5,
      judged: 17,
    });
  });

  it('a pool that came online is reconsidered: the continuation finds Ben, not Cal', async () => {
    const before = await sideEffects();
    const one = await firstPage();
    expect(one.best!.agent.id).not.toBe(r.ben);
    await beat('Ben box', PRIVATE_WORKER_VERSION);
    const two = await find(r.project!, one.scan.cursor!);
    expect(two).toMatchObject({
      outcome: 'runnable',
      match: { task: { id: r.bens }, agent: { id: r.ben }, workerPool: { id: r['Ben box'] } },
      scan: {
        continued: true,
        restarted: false,
        rechecked: 2,
        recovered: [{ id: r.ben, name: 'Ben' }],
        // Two rechecks, then Ben's three skipped waiting tasks and his own task; the recheck of
        // his first pair is reused, not previewed again. Within the preview bound.
        evaluated: 6,
        checked: 9,
        complete: true,
        cursor: null,
      },
    });
    // Reading, rechecking and continuing started, authorized and reserved nothing.
    expect(await sideEffects()).toEqual(before);
  });
});

const projectRepo = async (project: string) =>
  (
    await db.su.query<{ id: string }>(
      `SELECT r.id FROM repositories r JOIN applications a ON a.id = r.application_id WHERE a.owning_project_id = $1`,
      [project],
    )
  ).rows[0]?.id;
