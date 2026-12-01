import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodingSetup, ExecutionPolicy, InvitationCreated, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0114: once the first-run checklist has a task (asked for, found by the pair scan on any
 * page, offered as the ready task, or the next task after a cancelled attempt), its application,
 * repository, verification and connection steps describe that task's own repository, with the
 * exact repair action; before any task they still describe the project's best repository. An
 * auditor reads the same facts with role-appropriate actions. The start sends back the
 * repository the checklist judged, and a repository changed on the task since is refused (412).
 * Real PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
type Setup = ReturnType<typeof CodingSetup.parse>;
const stepOf = (s: Setup, key: string) => s.steps.find((x) => x.key === key)!;
const setup = async (project: string, q: Record<string, string> = {}, who = alice) =>
  CodingSetup.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup`, h)
        .query(q)
        .expect(200)
    ).body,
  );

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
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const agent = (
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
  return { company, agent };
}
/** A project owning one application; repositories are added to it. */
async function project(company: string, slug: string) {
  const id = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: id },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { id, app };
}
async function connection(company: string, name: string, status: 'active' | 'revoked') {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at, revoked_at, revoked_by)
       VALUES ($1,$2,'github',$3,'env:T_X_GH',$4,$5,'acme-bot',now(),
               CASE WHEN $4 = 'revoked' THEN now() END, CASE WHEN $4 = 'revoked' THEN $5::uuid END) RETURNING id`,
      [tenant, company, name, status, ids.alice],
    )
  ).rows[0]!.id;
}
async function githubRepo(app: string, name: string, conn?: string) {
  const repo = (
    await alice
      .post(`/v1/applications/${app}/repositories`, { url: `https://github.com/acme/${name}` }, h)
      .expect(201)
  ).body.id as string;
  if (conn)
    await db.su.query(
      `UPDATE repositories SET verification_status = 'verified', observed_at = now(), connection_id = $2 WHERE id = $1`,
      [repo, conn],
    );
  return repo;
}
async function localRepo(company: string, app: string, name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by, verification_status, observed_at)
       VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6,'verified',now()) RETURNING id`,
      [tenant, company, app, name, `file:///srv/git/acme/${name}`, ids.alice],
    )
  ).rows[0]!.id;
}
async function task(projectId: string, title: string, repositoryId: string, ready = true) {
  const id = Task.parse(
    (await alice.post(`/v1/projects/${projectId}/tasks`, { title, repositoryId }, h).expect(201))
      .body,
  ).id;
  if (ready) await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
const repoSteps = (s: Setup) =>
  ['repository_registered', 'repository_verified', 'github_connection'].map((k) => {
    const x = stepOf(s, k);
    return { key: k, state: x.state, subject: x.subject };
  });

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'first-run-repo-basis');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  const acme = await companyWith('acme');
  ids.company = acme.company;
  ids.cody = acme.agent;
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('verified A beside unverified B', () => {
  beforeAll(async () => {
    const p = await project(ids.company!, 'shop');
    ids.shop = p.id;
    ids.shopApp = p.app;
    ids.connA = await connection(ids.company!, 'Acme GitHub', 'active');
    ids.repoA = await githubRepo(p.app, 'shop-a', ids.connA);
    ids.repoB = await githubRepo(p.app, 'shop-b');
  });

  it('before any task, discovery picks the verified, usable repository of the project', async () => {
    const s = await setup(ids.shop!);
    expect(s.repositoryBasis).toEqual({
      source: 'project',
      taskId: null,
      taskTitle: null,
      repositoryId: ids.repoA,
    });
    expect(stepOf(s, 'repository_verified')).toMatchObject({
      state: 'done',
      subject: { type: 'repository', id: ids.repoA },
    });
  });

  it('the only ready task is on B: the steps describe B and link to its verification', async () => {
    ids.taskB = await task(ids.shop!, 'Fix the B header', ids.repoB!);
    const s = await setup(ids.shop!);
    expect(s.pairing).toMatchObject({ taskId: ids.taskB, repositoryId: ids.repoB });
    expect(s.repositoryBasis).toEqual({
      source: 'pair',
      taskId: ids.taskB,
      taskTitle: 'Fix the B header',
      repositoryId: ids.repoB,
    });
    const verify = stepOf(s, 'repository_verified');
    expect(verify).toMatchObject({
      state: 'todo',
      subject: { type: 'repository', id: ids.repoB, applicationId: ids.shopApp },
      links: [{ label: 'Task: Fix the B header', subject: { type: 'task', id: ids.taskB } }],
      nextAction: {
        kind: 'verify_repository',
        label: 'Verify the repository',
        permitted: true,
        target: { type: 'repository', id: ids.repoB, applicationId: ids.shopApp },
      },
    });
    expect(verify.evidence).toBe('acme/shop-b has never been verified.');
    expect(stepOf(s, 'repository_registered').evidence).toContain(
      '"Fix the B header" changes acme/shop-b, registered on shop web. The project has 2 repositories',
    );
    expect(stepOf(s, 'github_connection')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'connect_github' },
    });
    expect(stepOf(s, 'application').evidence).toContain('changes acme/shop-b of shop web');
    // Not ready: the task's own repository is unverified, whatever A looks like. ADR-0165: so
    // its coding run cannot start either; the preview's remedy verifies that repository.
    expect(s.ready).toBe(false);
    expect(stepOf(s, 'run_preview').nextAction).toMatchObject({
      kind: 'verify_repository',
      target: { type: 'repository', id: ids.repoB, applicationId: ids.shopApp },
    });
  });

  it('an auditor reads the same facts; every action names who may take it', async () => {
    const mine = await setup(ids.shop!);
    const theirs = await setup(ids.shop!, {}, carol);
    expect(theirs.repositoryBasis).toEqual(mine.repositoryBasis);
    expect(repoSteps(theirs)).toEqual(repoSteps(mine));
    expect(theirs.steps.map((x) => x.evidence)).toEqual(mine.steps.map((x) => x.evidence));
    expect(stepOf(theirs, 'repository_verified').nextAction).toMatchObject({
      kind: 'verify_repository',
      permitted: false,
      label: 'Owners, admins and members can: verify the repository',
    });
    expect(theirs.steps.every((x) => !x.nextAction || !x.nextAction.permitted)).toBe(true);
  });

  it('a task asked for on A: the steps follow A instead', async () => {
    ids.taskA = await task(ids.shop!, 'Fix the A footer', ids.repoA!);
    const s = await setup(ids.shop!, { task: ids.taskB! });
    expect(s.repositoryBasis).toMatchObject({ source: 'requested', repositoryId: ids.repoB });
    const a = await setup(ids.shop!, { task: ids.taskA! });
    expect(a.repositoryBasis).toEqual({
      source: 'requested',
      taskId: ids.taskA,
      taskTitle: 'Fix the A footer',
      repositoryId: ids.repoA,
    });
    expect(repoSteps(a)).toEqual([
      {
        key: 'repository_registered',
        state: 'done',
        subject: { type: 'repository', id: ids.repoA, applicationId: ids.shopApp },
      },
      {
        key: 'repository_verified',
        state: 'done',
        subject: { type: 'repository', id: ids.repoA, applicationId: ids.shopApp },
      },
      { key: 'github_connection', state: 'done', subject: { type: 'connection', id: ids.connA } },
    ]);
    expect(a.ready).toBe(true);
    // Unrequested, the scan prefers the task whose repository is verified and connected.
    const scan = await setup(ids.shop!);
    expect(scan.repositoryBasis).toMatchObject({ source: 'pair', taskId: ids.taskA });
  });

  it('another tenant cannot read the checklist', async () => {
    const other = await createTenant(bob, 'first-run-repo-basis-other');
    await bob
      .at(native.publicUrl)
      .get(`/v1/projects/${ids.shop}/coding-setup`, { 'X-Tenant-Id': other })
      .expect(404);
  });
});

describe('two verified repositories on different connections', () => {
  it('each task is judged on its own repository’s connection', async () => {
    const p = await project(ids.company!, 'two');
    const active = await connection(ids.company!, 'Main GitHub', 'active');
    const revoked = await connection(ids.company!, 'Old GitHub', 'revoked');
    const one = await githubRepo(p.app, 'two-one', active);
    const two = await githubRepo(p.app, 'two-two', revoked);
    const t1 = await task(p.id, 'Task on one', one);
    const t2 = await task(p.id, 'Task on two', two);
    const s1 = await setup(p.id, { task: t1 });
    expect(stepOf(s1, 'github_connection')).toMatchObject({
      state: 'done',
      subject: { type: 'connection', id: active },
    });
    expect(stepOf(s1, 'github_connection').evidence).toContain('Main GitHub');
    const s2 = await setup(p.id, { task: t2 });
    const c2 = stepOf(s2, 'github_connection');
    expect(c2).toMatchObject({
      state: 'todo',
      subject: { type: 'connection', id: revoked },
      links: [{ subject: { type: 'repository', id: two } }],
      nextAction: { kind: 'connect_github', permitted: true },
    });
    expect(c2.evidence).toBe('acme/two-two uses Old GitHub, which is revoked.');
    expect(stepOf(s2, 'repository_verified').state).toBe('done');
    expect(s2.ready).toBe(false);
    expect(s1.ready).toBe(true);
  });
});

describe('a local git task beside a GitHub task', () => {
  it('the local repository needs no connection; the GitHub one does', async () => {
    const p = await project(ids.company!, 'mixed');
    const gh = await githubRepo(p.app, 'mixed-gh');
    const local = await localRepo(ids.company!, p.app, 'mixed-local');
    const tg = await task(p.id, 'GitHub work', gh);
    const tl = await task(p.id, 'Local work', local);
    const sl = await setup(p.id, { task: tl });
    expect(stepOf(sl, 'github_connection')).toMatchObject({
      state: 'not_applicable',
      subject: { type: 'repository', id: local },
    });
    expect(stepOf(sl, 'repository_verified').state).toBe('done');
    const sg = await setup(p.id, { task: tg });
    expect(stepOf(sg, 'github_connection').state).toBe('todo');
    expect(stepOf(sg, 'repository_verified')).toMatchObject({
      state: 'todo',
      nextAction: { kind: 'verify_repository', target: { id: gh } },
    });
    // ADR-0165: verified for the catalog, but a coding run cannot prepare a local repository.
    expect(stepOf(sl, 'run_preview')).toMatchObject({ state: 'todo' });
    expect(stepOf(sl, 'run_preview').evidence).toContain(
      'acme/mixed-local is a local git repository',
    );
    // Unrequested: neither can start; each has one repository blocker, so the first scanned is
    // the pair shown (the GitHub task, created first).
    const scan = await setup(p.id);
    expect(scan.pairing).toMatchObject({ outcome: 'blocked' });
    expect(scan.repositoryBasis).toMatchObject({ source: 'pair', taskId: tg, repositoryId: gh });
  });
});

describe('a different pair on the next scan page', () => {
  it('page one follows the blocked task on A; page two the runnable task on B', async () => {
    const p = await project(ids.company!, 'paged');
    const conn = await connection(ids.company!, 'Paged GitHub', 'active');
    const a = await githubRepo(p.app, 'paged-a', conn);
    // ADR-0165: a runnable coding task needs a verified repository on an active connection.
    const b = await githubRepo(p.app, 'paged-b', conn);
    const gate = await task(p.id, 'Agree the API', a, false);
    for (let i = 1; i <= 6; i += 1) {
      const id = await task(p.id, `Waiting on A ${i}`, a);
      await db.su.query(
        `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
         SELECT tenant_id, company_id, $1, $2, 'needs the API' FROM tasks WHERE id = $1`,
        [id, gate],
      );
    }
    const runnable = await task(p.id, 'Runnable on B', b);
    const one = await setup(p.id);
    expect(one.pairing).toMatchObject({ outcome: 'blocked', complete: false });
    expect(one.repositoryBasis).toMatchObject({ source: 'pair', repositoryId: a });
    expect(stepOf(one, 'repository_verified').state).toBe('done');
    const two = await setup(p.id, { cursor: one.pairing!.cursor! });
    expect(two.pairing).toMatchObject({ outcome: 'runnable', taskId: runnable, continued: true });
    expect(two.repositoryBasis).toEqual({
      source: 'pair',
      taskId: runnable,
      taskTitle: 'Runnable on B',
      repositoryId: b,
    });
    expect(stepOf(two, 'repository_verified')).toMatchObject({
      state: 'done',
      subject: { type: 'repository', id: b },
    });
  });
});

describe('the next task after a cancelled attempt', () => {
  it('follows the next task’s repository, not the cancelled one’s', async () => {
    const p = await project(ids.company!, 'again');
    const conn = await connection(ids.company!, 'Again GitHub', 'active');
    const a = await githubRepo(p.app, 'again-a', conn);
    const b = await githubRepo(p.app, 'again-b');
    const first = await task(p.id, 'First attempt on A', a);
    const next = await task(p.id, 'Next on B', b);
    await db.su.query(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason)
       VALUES ($1,$2,$3,$4,$5,1,$6,'ollama','qwen3:4b','x',$7,'{}',ARRAY['workspace_read','workspace_write'],$8,'{}','failed',now(),'failed','model timed out')`,
      [
        tenant,
        ids.company,
        p.id,
        first,
        ids.cody,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    );
    for (const st of ['running', 'failed'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [first, st]);
    const v = (
      await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [first])
    ).rows[0]!.version;
    await alice
      .post(
        `/v1/tasks/${first}/transitions`,
        { to: 'cancelled', reason: 'wrong approach' },
        { ...h, 'If-Match': `"${v}"` },
      )
      .expect(200);
    const s = await setup(p.id);
    expect(s.rescanning).toBe(true);
    expect(s.repositoryBasis).toMatchObject({ source: 'pair', taskId: next, repositoryId: b });
    expect(stepOf(s, 'repository_verified')).toMatchObject({
      state: 'todo',
      subject: { type: 'repository', id: b },
    });
    // ADR-0165: the next task's repository is unverified, so its coding run cannot start yet;
    // the action opens the project's tasks to choose from.
    expect(stepOf(s, 'inspect_result').nextAction).toMatchObject({
      kind: 'choose_task',
      target: { type: 'project', id: p.id },
    });
  });
});

describe('a repository changed between the checklist and the start', () => {
  it('the start names the repository it was checked with and is refused for another', async () => {
    const p = await project(ids.company!, 'race');
    const conn = await connection(ids.company!, 'Race GitHub', 'active');
    const a = await githubRepo(p.app, 'race-a', conn);
    const b = await githubRepo(p.app, 'race-b', conn);
    const t = await task(p.id, 'Racing task', a);
    const s = await setup(p.id);
    const start = stepOf(s, 'run_preview').nextAction!;
    expect(start).toMatchObject({ kind: 'start_run', target: { id: t, repositoryId: a } });
    const v = (
      await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [t])
    ).rows[0]!.version;
    await alice
      .patch(`/v1/tasks/${t}`, { repositoryId: b }, { ...h, 'If-Match': `"${v}"` })
      .expect(200);
    const refused = await alice
      .post(
        `/v1/tasks/${t}/runs`,
        { agentId: ids.cody, expectedRepositoryId: start.target.repositoryId },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(412);
    expect(refused.body.code).toBe('precondition_failed');
    expect(refused.body.detail).toContain('repository changed');
    // A task without a repository is checked the same way (null).
    await alice
      .post(
        `/v1/tasks/${t}/runs`,
        { agentId: ids.cody, expectedRepositoryId: null },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(412);
    expect((await db.su.query(`SELECT 1 FROM agent_runs WHERE task_id = $1`, [t])).rowCount).toBe(
      0,
    );
    // An auditor still cannot start, whatever it names.
    await carol
      .post(
        `/v1/tasks/${t}/runs`,
        { agentId: ids.cody, expectedRepositoryId: b },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(403);
    // The checklist now follows the task's new repository.
    const after = await setup(p.id);
    expect(after.repositoryBasis).toMatchObject({ taskId: t, repositoryId: b });
    expect(stepOf(after, 'run_preview').nextAction?.target).toMatchObject({ repositoryId: b });
  });
});
