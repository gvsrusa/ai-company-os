import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0154: with kind=pull_request, text finds tracked pull requests by the stored title of the
 * task each delivers, ranked exact → prefix → contains, then most recently observed, then id;
 * the tenant and project filters apply before ranking and paging, LIKE metacharacters are
 * literal, and nothing is read from GitHub. Mixed search keeps finding pull requests by exact
 * reference only. Real Keycloak users, real PostgreSQL with RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
let githubCalls = 0;
const realFetch = globalThis.fetch;

const search = (c: ApiClient, q: string, extra = '', t = tenant) =>
  c
    .at(native.publicUrl)
    .get(
      `/v1/tenants/${t}/search?q=${encodeURIComponent(q)}${extra.includes('limit=') ? '' : '&limit=25'}${extra}`,
    );
const ok = async (c: ApiClient, q: string, extra = '', t = tenant) =>
  SearchPage.parse((await search(c, q, extra, t).expect(200)).body);
const prs = (page: SearchPage) => page.items.filter((i) => i.kind === 'pull_request');
const byTitle = (q: string, extra = '') => ok(alice, q, `&kind=pull_request${extra}`);

async function repo(t: string, company: string, app: string, owner: string, name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'github',$4,$5,'manual',$6,$7) RETURNING id`,
      [
        t,
        company,
        app,
        owner,
        name,
        `https://github.com/${owner}/${name}`,
        t === tenant ? ids.alice : ids.bob,
      ],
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

async function run(t: string, company: string, project: string, task: string, agentId: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,'failed','failed',now()) RETURNING id`,
      [
        t,
        company,
        project,
        task,
        agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        t === tenant ? ids.alice : ids.bob,
      ],
    )
  ).rows[0]!.id;
}

/** A tracked pull request, as a run would have opened it, observed `minutesAgo`. */
async function pullRequest(
  t: string,
  company: string,
  repositoryId: string,
  path: string,
  taskId: string,
  runId: string,
  number: number,
  state: 'open' | 'closed' | 'merged',
  minutesAgo: number,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, observed_at, needs_refresh)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,$10,'success',now() - make_interval(mins => $11),false) RETURNING id`,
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
        minutesAgo,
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
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'pr-title-search');
  bobTenant = await createTenant(bob, 'pr-title-search-other');
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');

  ids.orders = await repo(tenant, p.company, p.commerceApp, 'acme', 'orders');
  ids.insights = await repo(tenant, p.company, p.analyticsApp, 'acme', 'insights');
  const a = await agent(tenant, p.company, ids.alice);
  const pr = async (
    project: string,
    title: string,
    repositoryId: string,
    path: string,
    numbers: [number, 'open' | 'closed' | 'merged', number][],
  ) => {
    const k = await task(alice, project, title, tenant);
    const r = await run(tenant, p.company, project, k, a);
    const out: string[] = [];
    for (const [n, state, ago] of numbers)
      out.push(await pullRequest(tenant, p.company, repositoryId, path, k, r, n, state, ago));
    return { task: k, prs: out };
  };
  // One title in two projects; the same number (#7) in two repositories.
  const commerce = await pr(p.commerceProject, 'Invoice rounding fix', ids.orders, 'acme/orders', [
    [7, 'merged', 300],
    // A second pull request for the same task.
    [9, 'open', 10],
  ]);
  ids.commerceTask = commerce.task;
  [ids.orders7, ids.orders9] = commerce.prs as [string, string];
  const analytics = await pr(
    p.analyticsProject,
    'Invoice rounding fix',
    ids.insights,
    'acme/insights',
    [[7, 'closed', 60]],
  );
  ids.analyticsTask = analytics.task;
  ids.insights7 = analytics.prs[0]!;
  ids.prefix = (
    await pr(p.commerceProject, 'Invoice rounding fix, part two', ids.orders, 'acme/orders', [
      [11, 'open', 1],
    ])
  ).prs[0]!;
  ids.contains = (
    await pr(p.commerceProject, 'Revert invoice rounding fix', ids.orders, 'acme/orders', [
      [12, 'open', 0],
    ])
  ).prs[0]!;
  // LIKE metacharacters: only the title with a literal % or _ matches.
  ids.percent = (
    await pr(p.commerceProject, 'Raise cap to 100% for user_id', ids.orders, 'acme/orders', [
      [20, 'open', 5],
    ])
  ).prs[0]!;
  ids.lookalike = (
    await pr(p.commerceProject, 'Raise cap to 1000 for userXid', ids.orders, 'acme/orders', [
      [21, 'open', 5],
    ])
  ).prs[0]!;

  // Another tenant: the same repository identity, number and task title.
  const bRepo = await repo(bobTenant, bp.company, bp.commerceApp, 'acme', 'orders');
  const ba = await agent(bobTenant, bp.company, ids.bob);
  const bk = await task(bob, bp.commerceProject, 'Invoice rounding fix', bobTenant);
  const br = await run(bobTenant, bp.company, bp.commerceProject, bk, ba);
  ids.bobPr = await pullRequest(bobTenant, bp.company, bRepo, 'acme/orders', bk, br, 7, 'open', 1);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  globalThis.fetch = realFetch;
  await api?.close();
  await db?.drop();
});

describe('pull requests by delivered task title (ADR-0154)', () => {
  it('ranks exact, prefix and contains, then newest observed; each row names what tells it apart', async () => {
    const page = await byTitle('invoice rounding fix');
    expect(page.items.map((i) => i.id)).toEqual([
      // exact title: three pull requests, most recently observed first
      ids.orders9,
      ids.insights7,
      ids.orders7,
      ids.prefix,
      ids.contains,
    ]);
    expect(page.items.map((i) => i.match)).toEqual([
      'exact',
      'exact',
      'exact',
      'prefix',
      'contains',
    ]);
    const rows = page.items.slice(0, 3).map((i) => ({
      title: i.title,
      identifier: i.identifier,
      project: i.context.projectId,
      repository: i.pullRequest!.repository,
      number: i.pullRequest!.number,
      taskTitle: i.pullRequest!.taskTitle,
      state: i.pullRequest!.state,
      matchedOn: i.pullRequest!.matchedOn,
    }));
    expect(rows).toEqual([
      {
        title: 'acme/orders#9',
        identifier: null,
        project: p.commerceProject,
        repository: 'acme/orders',
        number: 9,
        taskTitle: 'Invoice rounding fix',
        state: 'open',
        matchedOn: 'task_title',
      },
      {
        title: 'acme/insights#7',
        identifier: null,
        project: p.analyticsProject,
        repository: 'acme/insights',
        number: 7,
        taskTitle: 'Invoice rounding fix',
        state: 'closed',
        matchedOn: 'task_title',
      },
      {
        title: 'acme/orders#7',
        identifier: null,
        project: p.commerceProject,
        repository: 'acme/orders',
        number: 7,
        taskTitle: 'Invoice rounding fix',
        state: 'merged',
        matchedOn: 'task_title',
      },
    ]);
    // Freshness stays visible: the stored observation time, not a GitHub read.
    for (const i of page.items) expect(i.updatedAt).toBe(i.pullRequest!.observedAt);
    expect(page.items.map((i) => i.pullRequest!.taskId).slice(0, 3)).toEqual([
      ids.commerceTask,
      ids.analyticsTask,
      ids.commerceTask,
    ]);
    // Never another tenant's pull request with the same identity and title.
    expect(page.items.map((i) => i.id)).not.toContain(ids.bobPr);
    expect(githubCalls).toBe(0);
  });

  it('keeps to one project before ranking and paging', async () => {
    const analytics = await byTitle('invoice rounding', `&projectId=${p.analyticsProject}`);
    expect(analytics.items.map((i) => i.id)).toEqual([ids.insights7]);
    const commerce = await byTitle('invoice rounding fix', `&projectId=${p.commerceProject}`);
    expect(commerce.items.map((i) => i.id)).toEqual([
      ids.orders9,
      ids.orders7,
      ids.prefix,
      ids.contains,
    ]);
    // Paged one at a time, the order is the same and the cursor is bound to the project.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let n = 0; n < 6; n += 1) {
      const page: SearchPage = await byTitle(
        'invoice rounding fix',
        `&projectId=${p.commerceProject}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual(commerce.items.map((i) => i.id));
    const first = await byTitle('invoice rounding fix', `&projectId=${p.commerceProject}&limit=1`);
    const replay = await search(
      alice,
      'invoice rounding fix',
      `&kind=pull_request&projectId=${p.analyticsProject}&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
    ).expect(400);
    expect(replay.body.code).toBe('invalid_cursor');
  });

  it('reads % and _ literally', async () => {
    expect((await byTitle('100%')).items.map((i) => i.id)).toEqual([ids.percent]);
    expect((await byTitle('user_id')).items.map((i) => i.id)).toEqual([ids.percent]);
    expect((await byTitle('%%')).items).toEqual([]);
    expect((await byTitle('__')).items).toEqual([]);
  });

  it('mixed search still finds pull requests by exact reference only', async () => {
    const mixed = await ok(alice, 'invoice rounding fix');
    expect(prs(mixed)).toEqual([]);
    expect(mixed.items.some((i) => i.kind === 'task')).toBe(true);
    const ref = prs(await ok(alice, 'acme/orders#7'));
    expect(ref.map((i) => [i.id, i.identifier, i.pullRequest!.matchedOn])).toEqual([
      [ids.orders7, 'reference', 'reference'],
    ]);
    const kindRef = await byTitle('acme/insights#7');
    expect(kindRef.items.map((i) => [i.id, i.match, i.identifier])).toEqual([
      [ids.insights7, 'exact', 'reference'],
    ]);
  });

  it('a disconnected repository keeps its stored observation readable', async () => {
    await db.su.query(
      `UPDATE repositories SET verification_status = 'unreachable', observed_at = now(), connection_id = NULL WHERE id = $1`,
      [ids.insights],
    );
    const found = await byTitle('invoice rounding', `&projectId=${p.analyticsProject}`);
    expect(found.items.map((i) => i.id)).toEqual([ids.insights7]);
    expect(found.items[0]!.pullRequest).toMatchObject({ state: 'closed', number: 7 });
    expect(
      Date.now() - new Date(found.items[0]!.pullRequest!.observedAt).getTime(),
    ).toBeGreaterThan(55 * 60_000);
    expect(githubCalls).toBe(0);
  });

  it('another tenant and a foreign project get nothing (negative)', async () => {
    const theirs = await ok(bob, 'invoice rounding fix', '&kind=pull_request', bobTenant);
    expect(theirs.items.map((i) => i.id)).toEqual([ids.bobPr]);
    // Their project under this tenant, or this tenant probed by them: not found.
    const foreign = await search(
      alice,
      'invoice rounding fix',
      `&kind=pull_request&projectId=${bp.commerceProject}`,
    ).expect(404);
    expect(foreign.body.code).toBe('not_found');
    await search(bob, 'invoice rounding fix', '&kind=pull_request').expect(404);
  });
});
