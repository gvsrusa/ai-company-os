import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0120: the tenant search keeps tasks, requirements and tracked pull requests to one project
 * (`projectId`), resolved under tenant RLS and applied before ranking, per-kind caps and paging,
 * with the project bound to the cursor. The pull request reference parser and stored-record-only
 * lookup are unchanged: nothing is read from GitHub. Real Keycloak users, real PostgreSQL + RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
let githubCalls = 0;
const realFetch = globalThis.fetch;
const TITLE = 'Reconcile ledger totals';

const search = (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  c
    .at(native.publicUrl)
    .get(`/v1/tenants/${t}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`);
const ok = async (c: ApiClient, q: string, extra: Record<string, string> = {}) =>
  SearchPage.parse((await search(c, q, extra).expect(200)).body);
const of = (page: SearchPage, kind: string) =>
  page.items.filter((i) => i.kind === kind).map((i) => i.id);

const task = async (project: string, title: string) =>
  Task.parse(
    (
      await alice
        .post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': tenant })
        .expect(201)
    ).body,
  ).id;

async function repo(app: string, owner: string, name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github',$4,$5,'manual',$6,$7) RETURNING id`,
      [tenant, p.company, app, owner, name, `https://github.com/${owner}/${name}`, ids.alice],
    )
  ).rows[0]!.id;
}

/** Arrange a tracked pull request as a run would have opened it (stored rows only). */
async function pullRequest(repositoryId: string, path: string, project: string, taskId: string) {
  const run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,'failed','failed',now()) RETURNING id`,
      [
        tenant,
        p.company,
        project,
        taskId,
        ids.agent,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, observed_at)
       VALUES ($1,$2,$3,$4,$5,42,$6,'work',$7,'main',$8,'open','success',now()) RETURNING id`,
      [
        tenant,
        p.company,
        repositoryId,
        taskId,
        run,
        `https://github.com/${path}/pull/42`,
        'a'.repeat(40),
        'b'.repeat(40),
      ],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/github/i.test(new URL(url).hostname)) githubCalls++;
    return realFetch(input, init);
  }) as typeof fetch;
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    github: () => {
      githubCalls++;
      throw new Error('search must not read GitHub');
    },
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'project-search');
  bobTenant = await createTenant(bob, 'project-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');
  ids.agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, ids.alice],
    )
  ).rows[0]!.id;

  // One identically titled task in Analytics, older than six in Commerce: tenant-wide, the
  // per-kind cap of 5 leaves the Analytics one out.
  ids.analyticsTask = await task(p.analyticsProject, TITLE);
  await db.su.query(`UPDATE tasks SET updated_at = now() - interval '1 day' WHERE id = $1`, [
    ids.analyticsTask,
  ]);
  ids.commerceTasks = '';
  const commerce: string[] = [];
  for (let i = 0; i < 6; i++) commerce.push(await task(p.commerceProject, TITLE));
  ids.commerceTasks = commerce.join(',');

  // `#42` in two repositories, one per project.
  const orders = await repo(p.commerceApp, 'acme', 'orders');
  const insights = await repo(p.analyticsApp, 'acme', 'insights');
  ids.ordersPr = await pullRequest(orders, 'acme/orders', p.commerceProject, commerce[0]!);
  ids.insightsPr = await pullRequest(
    insights,
    'acme/insights',
    p.analyticsProject,
    ids.analyticsTask,
  );
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  globalThis.fetch = realFetch;
  await api?.close();
  await db?.drop();
});

describe('project-scoped search (ADR-0120)', () => {
  it('keeps a bare #42 to the selected project, and finds both tenant-wide', async () => {
    expect(of(await ok(alice, '#42'), 'pull_request').sort()).toEqual(
      [ids.ordersPr, ids.insightsPr].sort(),
    );
    const commerce = await ok(alice, '#42', { projectId: p.commerceProject });
    expect(of(commerce, 'pull_request')).toEqual([ids.ordersPr]);
    expect(commerce.items.every((i) => i.context.projectId === p.commerceProject)).toBe(true);
    const analytics = await ok(alice, '#42', {
      projectId: p.analyticsProject,
      kind: 'pull_request',
    });
    expect(analytics.items.map((i) => i.id)).toEqual([ids.insightsPr]);
    expect(analytics.items[0]).toMatchObject({ identifier: 'number', match: 'exact' });
  });

  it('finds nothing in the selected project for a full URL of another project’s pull request', async () => {
    const url = 'https://github.com/acme/insights/pull/42';
    expect(of(await ok(alice, url), 'pull_request')).toEqual([ids.insightsPr]);
    expect((await ok(alice, url, { projectId: p.commerceProject })).items).toEqual([]);
    expect(
      (await ok(alice, 'acme/insights#42', { projectId: p.commerceProject, kind: 'pull_request' }))
        .items,
    ).toEqual([]);
    // Its record id, too, is kept to the project.
    expect((await ok(alice, ids.insightsPr!, { projectId: p.commerceProject })).items).toEqual([]);
    expect(
      of(await ok(alice, ids.insightsPr!, { projectId: p.analyticsProject }), 'pull_request'),
    ).toEqual([ids.insightsPr]);
  });

  it('applies the project before the per-kind cap, so a match below the tenant-wide cap is found', async () => {
    const wide = of(await ok(alice, TITLE), 'task');
    expect(wide).toHaveLength(5);
    expect(wide).not.toContain(ids.analyticsTask);
    const scoped = await ok(alice, TITLE, { projectId: p.analyticsProject });
    expect(of(scoped, 'task')).toEqual([ids.analyticsTask]);
    // Only project-scoped kinds are searched: the project itself or its company is not listed.
    // ADR-0140: the task's run (recorded in this project) is listed by its task title.
    expect(
      scoped.items.every((i) => ['task', 'requirement', 'pull_request', 'run'].includes(i.kind)),
    ).toBe(true);
    expect(scoped.items.filter((i) => i.kind === 'run').map((i) => i.context.projectId)).toEqual([
      p.analyticsProject,
    ]);
    expect(
      (await ok(alice, 'Analytics', { projectId: p.analyticsProject })).items.map((i) => i.kind),
    ).not.toContain('project');
    const commerce = of(
      await ok(alice, TITLE, { projectId: p.commerceProject, kind: 'task' }),
      'task',
    );
    expect(commerce.sort()).toEqual(ids.commerceTasks!.split(',').sort());
  });

  it('binds the project to the cursor', async () => {
    const first = await ok(alice, TITLE, {
      projectId: p.commerceProject,
      kind: 'task',
      limit: '4',
    });
    expect(first.items).toHaveLength(4);
    const cursor = first.nextCursor!;
    expect(cursor).toEqual(expect.any(String));
    const replay = async (extra: Record<string, string>) =>
      (await search(alice, TITLE, { kind: 'task', limit: '4', cursor, ...extra }).expect(400)).body
        .code;
    expect(await replay({ projectId: p.analyticsProject })).toBe('invalid_cursor');
    expect(await replay({})).toBe('invalid_cursor');
    expect(
      (
        await search(alice, TITLE, {
          kind: 'pull_request',
          projectId: p.commerceProject,
          limit: '4',
          cursor,
        }).expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    // The tenant-wide cursor does not continue a project-scoped search either.
    const wide = await ok(alice, TITLE, { kind: 'task', limit: '4' });
    expect(
      (
        await search(alice, TITLE, {
          kind: 'task',
          projectId: p.commerceProject,
          limit: '4',
          cursor: wide.nextCursor!,
        }).expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    const second = await ok(alice, TITLE, {
      projectId: p.commerceProject,
      kind: 'task',
      limit: '4',
      cursor,
    });
    expect(second.items).toHaveLength(2);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((i) => i.id).sort()).toEqual(
      ids.commerceTasks!.split(',').sort(),
    );
  });

  it('refuses a project the caller cannot see and a kind the scope does not cover', async () => {
    expect(
      (await search(alice, '#42', { projectId: bp.commerceProject }).expect(404)).body.code,
    ).toBe('not_found');
    expect((await search(alice, '#42', { projectId: randomUUID() }).expect(404)).body.code).toBe(
      'not_found',
    );
    // Another tenant cannot scope to this tenant's project from its own tenant.
    expect(
      (await search(bob, '#42', { projectId: p.commerceProject }, bobTenant).expect(404)).body.code,
    ).toBe('not_found');
    // A non-member cannot search this tenant at all.
    await search(bob, '#42', { projectId: p.commerceProject }).expect(404);
    const bad = await search(alice, '#42', {
      projectId: p.commerceProject,
      kind: 'company',
    }).expect(400);
    expect(bad.body).toMatchObject({
      code: 'validation_failed',
      errors: [expect.objectContaining({ path: 'projectId' })],
    });
    expect(
      (await search(alice, TITLE, { projectId: p.commerceProject, status: 'draft' }).expect(400))
        .body.code,
    ).toBe('validation_failed');
  });

  it('a member scopes to a project until their membership is suspended', async () => {
    expect(of(await ok(dave, '#42', { projectId: p.analyticsProject }), 'pull_request')).toEqual([
      ids.insightsPr,
    ]);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      const r = await search(dave, '#42', { projectId: p.analyticsProject }).expect(404);
      expect(r.body.code).toBe('not_found');
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
  });

  it('made no request to GitHub', () => {
    expect(githubCalls).toBe(0);
  });
});
