import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0115: the tenant search resolves a pasted pull request reference (its GitHub URL,
 * `owner/repo#n`, a bare `#n`, or its record id) to the tracked pull request and its task, from
 * stored rows under tenant RLS and with no request to GitHub. A bare number lists every visible
 * match with repository and project. Real Keycloak users, real PostgreSQL with RLS.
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
/** Requests the API made to GitHub: through its adapter, or any fetch naming github. */
let githubCalls = 0;
const realFetch = globalThis.fetch;

const search = (c: ApiClient, q: string, t = tenant, extra = '') =>
  c
    .at(native.publicUrl)
    .get(
      `/v1/tenants/${t}/search?q=${encodeURIComponent(q)}${extra.includes('limit=') ? '' : '&limit=25'}${extra}`,
    );
const ok = async (c: ApiClient, q: string, t = tenant, extra = '') =>
  SearchPage.parse((await search(c, q, t, extra).expect(200)).body);
const prs = (page: SearchPage) => page.items.filter((i) => i.kind === 'pull_request');

async function repo(t: string, company: string, app: string, owner: string, name: string) {
  const by = t === tenant ? ids.alice : ids.bob;
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github',$4,$5,'manual',$6,$7) RETURNING id`,
      [t, company, app, owner, name, `https://github.com/${owner}/${name}`, by],
    )
  ).rows[0]!.id;
}

async function agent(t: string, company: string, by: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [t, company, `sha256:${'a'.repeat(64)}`, by],
    )
  ).rows[0]!.id;
}

async function run(
  t: string,
  company: string,
  project: string,
  task: string,
  agentId: string,
  by: string,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,'failed','failed',now()) RETURNING id`,
      [t, company, project, task, agentId, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, by],
    )
  ).rows[0]!.id;
}

/** Arrange: a pull request the product tracks, as a run would have opened and refreshed it. */
async function pullRequest(
  t: string,
  company: string,
  repositoryId: string,
  path: string,
  taskId: string,
  runId: string,
  number: number,
  state: 'open' | 'closed' | 'merged',
  observedMinutesAgo: number,
  needsRefresh = false,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, observed_at, needs_refresh)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,$10,'success',now() - make_interval(mins => $11),$12) RETURNING id`,
      [
        t,
        company,
        repositoryId,
        taskId,
        runId,
        number,
        `https://github.com/${path}/pull/${number}`,
        'a'.repeat(40),
        'b'.repeat(40),
        state,
        observedMinutesAgo,
        needsRefresh,
      ],
    )
  ).rows[0]!.id;
}

const task = async (c: ApiClient, project: string, title: string, t: string) =>
  Task.parse(
    (await c.post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': t }).expect(201))
      .body,
  ).id;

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
  tenant = await createTenant(alice, 'pr-search');
  bobTenant = await createTenant(bob, 'pr-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');

  // One number in two repositories of one tenant, in two projects; the same repository identity
  // (and number) in another tenant.
  ids.orders = await repo(tenant, p.company, p.commerceApp, 'Acme', 'orders');
  ids.insights = await repo(tenant, p.company, p.analyticsApp, 'acme', 'insights');
  ids.bobOrders = await repo(bobTenant, bp.company, bp.commerceApp, 'acme', 'orders');

  const a = await agent(tenant, p.company, ids.alice);
  ids.ordersTask = await task(alice, p.commerceProject, 'Fix #42 rounding in totals', tenant);
  ids.insightsTask = await task(alice, p.analyticsProject, 'Chart refresh', tenant);
  const r1 = await run(tenant, p.company, p.commerceProject, ids.ordersTask, a, ids.alice);
  const r2 = await run(tenant, p.company, p.analyticsProject, ids.insightsTask, a, ids.alice);
  ids.ordersPr = await pullRequest(
    tenant,
    p.company,
    ids.orders,
    'Acme/orders',
    ids.ordersTask,
    r1,
    42,
    'merged',
    120,
  );
  ids.insightsPr = await pullRequest(
    tenant,
    p.company,
    ids.insights,
    'acme/insights',
    ids.insightsTask,
    r2,
    42,
    'open',
    5,
    true,
  );
  const ba = await agent(bobTenant, bp.company, ids.bob);
  ids.bobTask = await task(bob, bp.commerceProject, 'Their totals', bobTenant);
  const br = await run(bobTenant, bp.company, bp.commerceProject, ids.bobTask, ba, ids.bob);
  ids.bobPr = await pullRequest(
    bobTenant,
    bp.company,
    ids.bobOrders,
    'acme/orders',
    ids.bobTask,
    br,
    42,
    'open',
    1,
  );
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  globalThis.fetch = realFetch;
  await api?.close();
  await db?.drop();
});

describe('pull request references (ADR-0115)', () => {
  it('resolves an exact GitHub URL to the tracked pull request, its task and last observed state', async () => {
    const page = await ok(alice, 'https://github.com/acme/orders/pull/42');
    expect(prs(page)).toHaveLength(1);
    const [hit] = prs(page);
    expect(page.items[0]).toEqual(hit);
    expect(hit).toMatchObject({
      kind: 'pull_request',
      id: ids.ordersPr,
      title: 'Acme/orders#42',
      match: 'exact',
      identifier: 'url',
      context: {
        companyId: p.company,
        projectId: p.commerceProject,
        applicationId: p.commerceApp,
        repositoryId: ids.orders,
        repositoryName: 'Acme/orders',
      },
      knowledge: null,
      requirement: null,
      pullRequest: {
        repository: 'Acme/orders',
        number: 42,
        url: 'https://github.com/Acme/orders/pull/42',
        state: 'merged',
        checksStatus: 'success',
        needsRefresh: false,
        taskId: ids.ordersTask,
        taskTitle: 'Fix #42 rounding in totals',
      },
    });
    const observed = new Date(hit!.pullRequest!.observedAt).getTime();
    expect(Date.now() - observed).toBeGreaterThan(110 * 60_000);
    expect(hit!.updatedAt).toBe(hit!.pullRequest!.observedAt);
    // A tab of the page, a fragment, and any letter case are the same pull request.
    for (const q of [
      'https://github.com/ACME/Orders/pull/42/files',
      'https://github.com/acme/orders/pull/42#issuecomment-1',
    ])
      expect(prs(await ok(alice, q)).map((i) => i.id)).toEqual([ids.ordersPr]);
    // The pull request opens on its task, which the caller can read.
    await alice.get(`/v1/tasks/${hit!.pullRequest!.taskId}`, { 'X-Tenant-Id': tenant }).expect(200);
  });

  it('resolves owner/repo#n, and the record id', async () => {
    const byRef = prs(await ok(alice, 'acme/insights#42'));
    expect(byRef.map((i) => [i.id, i.identifier])).toEqual([[ids.insightsPr, 'reference']]);
    expect(byRef[0]!.pullRequest).toMatchObject({ state: 'open', needsRefresh: true });
    const byId = await ok(alice, ids.ordersPr!.toUpperCase());
    expect(prs(byId).map((i) => [i.id, i.identifier])).toEqual([[ids.ordersPr, 'id']]);
    const only = await ok(alice, ids.insightsPr!, tenant, '&kind=pull_request');
    expect(only.items.map((i) => i.id)).toEqual([ids.insightsPr]);
  });

  it('lists every visible pull request of a bare #n with repository and project, newest read first', async () => {
    const page = await ok(alice, '#42');
    const found = prs(page);
    expect(found.map((i) => i.id)).toEqual([ids.insightsPr, ids.ordersPr]);
    expect(found.map((i) => [i.identifier, i.context.repositoryName, i.context.projectId])).toEqual(
      [
        ['number', 'acme/insights', p.analyticsProject],
        ['number', 'Acme/orders', p.commerceProject],
      ],
    );
    // Other kinds still read `#42` as title text, ranked after the identifier matches.
    const titled = page.items.filter((i) => i.kind === 'task');
    expect(titled.map((i) => i.id)).toEqual([ids.ordersTask]);
    expect(page.items.slice(0, 2).every((i) => i.kind === 'pull_request')).toBe(true);
  });

  it('finds nothing for an untracked pull request, and never reads GitHub', async () => {
    const before = githubCalls;
    for (const q of [
      'acme/orders#43',
      'https://github.com/acme/orders/pull/43',
      'acme/unknown#42',
      '#43',
      'https://github.com/acme/billing/pull/42',
    ])
      expect(prs(await ok(alice, q)), q).toEqual([]);
    // Everything above, and the resolving searches of this file, made no GitHub request.
    expect(githubCalls).toBe(before);
    expect(githubCalls).toBe(0);
  });

  it('treats malformed and unrelated URLs as text: no pull request, no error', async () => {
    for (const q of [
      'https://github.com/acme/orders/issues/42',
      'https://github.com/acme/orders/pull/0',
      'https://github.com/acme/orders/pull/42abc',
      'http://github.com/acme/orders/pull/42',
      'https://gitlab.com/acme/orders/pull/42',
      'https://github.com.evil.test/acme/orders/pull/42',
      'acme/orders#2147483648',
      '#0',
    ])
      expect(prs(await ok(alice, q)), q).toEqual([]);
    expect(githubCalls).toBe(0);
  });

  it('binds paged results to the normalized reference and kind', async () => {
    const first = await ok(alice, '#42', tenant, '&kind=pull_request&limit=1');
    expect(first.items.map((i) => i.id)).toEqual([ids.insightsPr]);
    expect(first.nextCursor).not.toBeNull();
    const c = encodeURIComponent(first.nextCursor!);
    const second = await ok(alice, '#42', tenant, `&kind=pull_request&limit=1&cursor=${c}`);
    expect(second.items.map((i) => i.id)).toEqual([ids.ordersPr]);
    expect(second.nextCursor).toBeNull();
    // Another number, another kind or another reference cannot replay it.
    for (const [q, kind] of [
      ['#43', 'pull_request'],
      ['#42', 'task'],
      ['acme/orders#42', 'pull_request'],
    ] as const) {
      const r = await search(alice, q, tenant, `&kind=${kind}&limit=1&cursor=${c}`).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
  });
});

describe('isolation (negative)', () => {
  it('keeps one repository identity in two tenants apart', async () => {
    const mine = prs(await ok(alice, 'https://github.com/acme/orders/pull/42'));
    expect(mine.map((i) => i.id)).toEqual([ids.ordersPr]);
    const theirs = prs(await ok(bob, 'https://github.com/acme/orders/pull/42', bobTenant));
    expect(theirs.map((i) => i.id)).toEqual([ids.bobPr]);
    expect(prs(await ok(alice, '#42')).map((i) => i.id)).not.toContain(ids.bobPr);
    expect(prs(await ok(alice, ids.bobPr!))).toEqual([]);
    expect(prs(await ok(bob, ids.ordersPr!, bobTenant))).toEqual([]);
    // Another tenant's member probing this tenant gets the uniform 404.
    const r = await search(bob, '#42').expect(404);
    expect(r.body.code).toBe('not_found');
  });

  it('a member finds the pull request until their membership is suspended', async () => {
    expect(prs(await ok(dave, 'acme/orders#42')).map((i) => i.id)).toEqual([ids.ordersPr]);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      const r = await search(dave, 'acme/orders#42').expect(404);
      expect(r.body.code).toBe('not_found');
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
    expect(prs(await ok(dave, '#42'))).toHaveLength(2);
  });
});
