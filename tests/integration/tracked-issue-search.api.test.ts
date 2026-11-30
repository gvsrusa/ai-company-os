import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0193: the tenant search resolves a pasted GitHub issue URL to the task its stored tracker
 * link names, and `owner/repo#n` (or `#n`) to every visible tracked issue and pull request, each
 * labelled by kind. Read from stored links only, with the task as titled now, the recorded sync
 * state and the open conflict; nothing is fetched from or synced to GitHub. Real Keycloak users,
 * real PostgreSQL with RLS.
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
const issues = (page: SearchPage) => page.items.filter((i) => i.kind === 'issue');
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

/** Arrange: a task linked to a GitHub issue, as the tracker link route stores it. */
async function link(
  t: string,
  company: string,
  repositoryId: string,
  path: string,
  taskId: string,
  number: number,
  synced: 'in_sync' | 'conflict' | null,
  by: string,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO tracker_links (tenant_id, company_id, task_id, provider, repository_id, issue_number, issue_url, created_by, last_sync_status, last_synced_at)
       VALUES ($1,$2,$3,'github_issues',$4,$5,$6,$7,$8::text,
               CASE WHEN $8::text IS NULL THEN NULL ELSE now() - interval '30 minutes' END)
       RETURNING id`,
      [
        t,
        company,
        taskId,
        repositoryId,
        number,
        `https://github.com/${path}/issues/${number}`,
        by,
        synced,
      ],
    )
  ).rows[0]!.id;
}

async function conflict(
  t: string,
  company: string,
  linkId: string,
  taskId: string,
  by: string,
  resolved: boolean,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO tracker_conflicts (tenant_id, company_id, link_id, task_id, reason, local_snapshot, external_snapshot, detected_by, status, resolution, resolved_by, resolved_at)
       VALUES ($1,$2,$3,$4,'both_changed','{}','{}',$5,$6,$7,$8,$9) RETURNING id`,
      [
        t,
        company,
        linkId,
        taskId,
        by,
        resolved ? 'resolved' : 'open',
        resolved ? 'platform' : null,
        resolved ? by : null,
        resolved ? new Date() : null,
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

/** A tracked pull request with the same number as an issue in the same repository. */
async function pullRequest(
  t: string,
  company: string,
  repositoryId: string,
  path: string,
  taskId: string,
  project: string,
  number: number,
) {
  const agentId = await agent(t, company, ids.alice!);
  const run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,'failed','failed',now()) RETURNING id`,
      [
        t,
        company,
        project,
        taskId,
        agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
      ],
    )
  ).rows[0]!.id;
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, checks_status, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open','success',now()) RETURNING id`,
      [
        t,
        company,
        repositoryId,
        taskId,
        run,
        number,
        `https://github.com/${path}/pull/${number}`,
        'a'.repeat(40),
        'b'.repeat(40),
      ],
    )
  ).rows[0]!.id;
}

const task = async (c: ApiClient, project: string, title: string, t: string) =>
  Task.parse(
    (await c.post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': t }).expect(201))
      .body,
  ).id;

/** The tracker link rows as stored: a search must leave every one of them unchanged. */
const linkState = async () =>
  (
    await db.su.query(
      `SELECT id, version, needs_sync, last_synced_at, last_sync_status, updated_at
         FROM tracker_links ORDER BY id`,
    )
  ).rows;

beforeAll(async () => {
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/github/i.test(new URL(url).hostname)) githubCalls++;
    return realFetch(input, init);
  }) as typeof fetch;
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  // Offline: any GitHub client the API would build fails, so a match can only come from storage.
  api = await startApi(db, {
    github: () => {
      githubCalls++;
      throw new Error('search must not read GitHub');
    },
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'issue-search');
  bobTenant = await createTenant(bob, 'issue-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');

  // Issue #7 in two repositories of one tenant (two projects), and in another tenant.
  ids.orders = await repo(tenant, p.company, p.commerceApp, 'Acme', 'orders');
  ids.insights = await repo(tenant, p.company, p.analyticsApp, 'acme', 'insights');
  ids.bobOrders = await repo(bobTenant, bp.company, bp.commerceApp, 'acme', 'orders');

  ids.ordersTask = await task(alice, p.commerceProject, 'Rounding in totals', tenant);
  ids.insightsTask = await task(alice, p.analyticsProject, 'Chart refresh', tenant);
  ids.prTask = await task(alice, p.commerceProject, 'Totals pull request work', tenant);
  ids.ordersLink = await link(
    tenant,
    p.company,
    ids.orders,
    'Acme/orders',
    ids.ordersTask,
    7,
    'conflict',
    ids.alice,
  );
  ids.insightsLink = await link(
    tenant,
    p.company,
    ids.insights,
    'acme/insights',
    ids.insightsTask,
    7,
    'in_sync',
    ids.alice,
  );
  ids.openConflict = await conflict(
    tenant,
    p.company,
    ids.ordersLink,
    ids.ordersTask,
    ids.alice,
    false,
  );
  // A resolved conflict on the other link is history, not an open conflict.
  await conflict(tenant, p.company, ids.insightsLink, ids.insightsTask, ids.alice, true);
  // Pull request #7 in the same repository as issue #7: a different record.
  ids.ordersPr = await pullRequest(
    tenant,
    p.company,
    ids.orders,
    'Acme/orders',
    ids.prTask,
    p.commerceProject,
    7,
  );

  ids.bobTask = await task(bob, bp.commerceProject, 'Their totals', bobTenant);
  ids.bobLink = await link(
    bobTenant,
    bp.company,
    ids.bobOrders,
    'acme/orders',
    ids.bobTask,
    7,
    null,
    ids.bob,
  );
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  globalThis.fetch = realFetch;
  await api?.close();
  await db?.drop();
});

describe('tracked issue references (ADR-0193)', () => {
  it('resolves an exact issue URL to its linked task, sync state and open conflict', async () => {
    const before = await linkState();
    const page = await ok(alice, 'https://github.com/acme/orders/issues/7');
    // An issue URL is looked up among tracked issues only.
    expect(page.items.map((i) => i.kind)).toEqual(['issue']);
    expect(page.items[0]).toMatchObject({
      kind: 'issue',
      id: ids.ordersLink,
      title: 'Acme/orders#7',
      match: 'exact',
      identifier: 'url',
      context: {
        companyId: p.company,
        projectId: p.commerceProject,
        repositoryId: ids.orders,
        repositoryName: 'Acme/orders',
      },
      pullRequest: null,
      issue: {
        repository: 'Acme/orders',
        number: 7,
        url: 'https://github.com/Acme/orders/issues/7',
        taskId: ids.ordersTask,
        taskTitle: 'Rounding in totals',
        syncStatus: 'conflict',
        needsSync: false,
        openConflictId: ids.openConflict,
      },
    });
    expect(page.items[0]!.issue!.lastSyncedAt).not.toBeNull();
    // Letter case, a trailing slash and a comment anchor are the same issue.
    for (const q of [
      'https://github.com/ACME/Orders/issues/7/',
      'https://github.com/acme/orders/issues/7#issuecomment-99',
    ])
      expect(
        issues(await ok(alice, q)).map((i) => i.id),
        q,
      ).toEqual([ids.ordersLink]);
    // The other repository's #7 has a resolved conflict only: no open conflict indicator.
    const other = issues(await ok(alice, 'https://github.com/acme/insights/issues/7'));
    expect(other.map((i) => [i.id, i.issue?.openConflictId, i.issue?.syncStatus])).toEqual([
      [ids.insightsLink, null, 'in_sync'],
    ]);
    // Opens on the task, which the caller can read; a member may search as well.
    await alice.get(`/v1/tasks/${ids.ordersTask}`, { 'X-Tenant-Id': tenant }).expect(200);
    expect(
      issues(await ok(dave, 'https://github.com/acme/orders/issues/7')).map((i) => i.id),
    ).toEqual([ids.ordersLink]);
    // Reading changed no link, and nothing reached GitHub (offline).
    expect(await linkState()).toEqual(before);
    expect(githubCalls).toBe(0);
  });

  it('tells an issue URL from a pull request URL of the same number', async () => {
    const byIssue = await ok(alice, 'https://github.com/acme/orders/issues/7');
    expect(prs(byIssue)).toEqual([]);
    const byPr = await ok(alice, 'https://github.com/acme/orders/pull/7');
    expect(prs(byPr).map((i) => i.id)).toEqual([ids.ordersPr]);
    expect(issues(byPr)).toEqual([]);
  });

  it('labels every visible match of owner/repo#n and #n as an issue or a pull request', async () => {
    const ref = await ok(alice, 'acme/orders#7');
    expect(
      ref.items
        .filter((i) => i.identifier === 'reference')
        .map((i) => [i.kind, i.id])
        .sort(),
    ).toEqual(
      [
        ['issue', ids.ordersLink],
        ['pull_request', ids.ordersPr],
      ].sort(),
    );
    // Duplicate issue numbers in two repositories: the bare number lists both, by repository.
    const bare = issues(await ok(alice, '#7'));
    expect(bare.map((i) => i.id).sort()).toEqual([ids.ordersLink, ids.insightsLink].sort());
    expect(bare.every((i) => i.identifier === 'number')).toBe(true);
    expect(new Set(bare.map((i) => i.context.repositoryName))).toEqual(
      new Set(['Acme/orders', 'acme/insights']),
    );
    // The link id finds that link alone.
    expect(issues(await ok(alice, ids.insightsLink!)).map((i) => [i.id, i.identifier])).toEqual([
      [ids.insightsLink, 'id'],
    ]);
  });

  it('shows a renamed task under its current title', async () => {
    await db.su.query(`UPDATE tasks SET title = 'Rounding in totals (renamed)' WHERE id = $1`, [
      ids.ordersTask,
    ]);
    const [hit] = issues(await ok(alice, 'https://github.com/acme/orders/issues/7'));
    expect(hit?.issue?.taskTitle).toBe('Rounding in totals (renamed)');
    expect(hit?.issue?.taskId).toBe(ids.ordersTask);
  });

  it('applies the project filter before ranking and limits', async () => {
    const scoped = await ok(alice, '#7', tenant, `&projectId=${p.analyticsProject}`);
    expect(issues(scoped).map((i) => i.id)).toEqual([ids.insightsLink]);
    const asKind = await ok(
      alice,
      '#7',
      tenant,
      `&kind=issue&projectId=${p.commerceProject}&limit=1`,
    );
    expect(asKind.items.map((i) => i.id)).toEqual([ids.ordersLink]);
    expect(asKind.nextCursor).toBeNull();
    // Without a project, one page of one holds one of two, with a next page.
    const first = await ok(alice, '#7', tenant, '&kind=issue&limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const second = await ok(
      alice,
      '#7',
      tenant,
      `&kind=issue&limit=1&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect([first.items[0]!.id, second.items[0]!.id].sort()).toEqual(
      [ids.ordersLink, ids.insightsLink].sort(),
    );
    // A project in another tenant is not found.
    const r = await search(alice, '#7', tenant, `&projectId=${bp.commerceProject}`).expect(404);
    expect(r.body.code).toBe('not_found');
  });

  it('finds no task for an untracked issue or a malformed URL, and attempts no sync', async () => {
    const before = await linkState();
    for (const q of [
      'https://github.com/acme/orders/issues/8',
      'https://github.com/acme/billing/issues/7',
      'acme/orders#8',
      '#8',
      'https://github.com/acme/orders/issues/0',
      'https://github.com/acme/orders/issues/7abc',
      'https://github.com/acme/orders/issue/7',
      'http://github.com/acme/orders/issues/7',
      'https://github.com.evil.test/acme/orders/issues/7',
      'https://gitlab.com/acme/orders/issues/7',
      'acme/orders#2147483648',
    ]) {
      const page = await ok(alice, q);
      expect(issues(page), q).toEqual([]);
      expect(
        page.items.filter((i) => i.kind === 'task' && i.id === ids.ordersTask),
        q,
      ).toEqual([]);
    }
    expect(await linkState()).toEqual(before);
    expect(githubCalls).toBe(0);
  });
});

describe('isolation (negative)', () => {
  it('keeps the same repository identity and issue in two tenants apart', async () => {
    const mine = issues(await ok(alice, 'https://github.com/acme/orders/issues/7'));
    expect(mine.map((i) => i.id)).toEqual([ids.ordersLink]);
    const theirs = issues(await ok(bob, 'https://github.com/acme/orders/issues/7', bobTenant));
    expect(theirs.map((i) => [i.id, i.issue?.syncStatus])).toEqual([[ids.bobLink, null]]);
    expect(issues(await ok(alice, '#7')).map((i) => i.id)).not.toContain(ids.bobLink);
    expect(issues(await ok(alice, ids.bobLink!))).toEqual([]);
    // Another tenant's member probing this tenant gets the uniform 404.
    const r = await search(bob, 'https://github.com/acme/orders/issues/7').expect(404);
    expect(r.body.code).toBe('not_found');
  });
});
