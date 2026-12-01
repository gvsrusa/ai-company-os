import { runFinder } from '../support/run-finder.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0146: the explicit run finder (`GET /v1/tenants/:tenantId/run-search`) finds agent runs in
 * every project of the tenant by task title (pinned brief title or current title), by recorded
 * state alone, or both, optionally kept to one recorded project. Filters apply before ranking
 * and the keyset; the cursor is bound to tenant, reader, text, state and project. The ordinary
 * mixed search keeps runs identifier-only outside a project. Runs are arranged as stored rows
 * (superuser); every read is a real Keycloak user under RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor (run.read)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};
const tied: string[] = [];

type Page = ReturnType<typeof SearchPage.parse>;
const { find, ok } = runFinder(
  () => native.publicUrl,
  () => tenant,
);
const idsOf = (page: Page) => page.items.map((i) => i.id);

async function all(c: ApiClient, query: Record<string, string>): Promise<Page['items']> {
  const seen: Page['items'] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await ok(c, { ...query, ...(cursor ? { cursor } : {}) });
    seen.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return seen;
}

const task = async (project: string, title: string, t = tenant, c: ApiClient = alice) =>
  Task.parse(
    (await c.post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': t }).expect(201))
      .body,
  ).id;

interface RunSpec {
  tenant?: string;
  company?: string;
  project: string;
  task: string;
  agent?: string;
  by?: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  pinned: boolean;
  ago: number;
}
const OUTCOME = { succeeded: 'completed_unverified', failed: 'failed', cancelled: 'cancelled' };
async function run(s: RunSpec) {
  const ended = s.state === 'succeeded' || s.state === 'failed' || s.state === 'cancelled';
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, brief_snapshot, instructions_snapshot, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               $9,$10,CASE WHEN $11 THEN agent_run_brief($4) END,NULL,
               now() - make_interval(mins => $12 + 2),
               CASE WHEN $9 = 'queued' THEN NULL ELSE now() - make_interval(mins => $12 + 1) END,
               CASE WHEN $13 THEN now() - make_interval(mins => $12) ELSE NULL END)
       RETURNING id`,
      [
        s.tenant ?? tenant,
        s.company ?? p.company,
        s.project,
        s.task,
        s.agent ?? ids.agent,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        s.by ?? ids.alice,
        s.state,
        ended ? OUTCOME[s.state as keyof typeof OUTCOME] : null,
        s.pinned,
        s.ago,
        ended,
      ],
    )
  ).rows[0]!.id;
}

async function agent(t: string, company: string, by: string, name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,$3,$4,'Eng','x',$5,ARRAY['test:scripted'],$6) RETURNING id`,
      [t, company, name.toLowerCase(), name, `sha256:${'a'.repeat(64)}`, by],
    )
  ).rows[0]!.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'run-finder');
  bobTenant = await createTenant(bob, 'run-finder-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  ids.agent = await agent(tenant, p.company, ids.alice, 'Devi');

  // A second company with an identically named project and task.
  const h = { 'X-Tenant-Id': tenant };
  ids.globex = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id as string;
  ids.globexProject = (
    await alice
      .post(`/v1/companies/${ids.globex}/projects`, { slug: 'commerce', name: 'Commerce' }, h)
      .expect(201)
  ).body.id as string;
  ids.globexAgent = await agent(tenant, ids.globex, ids.alice, 'Gale');

  ids.checkoutAcme = await task(p.commerceProject, 'Fix checkout flow');
  ids.checkoutGlobex = await task(ids.globexProject, 'Fix checkout flow');
  runs.acmeFailed = await run({
    project: p.commerceProject,
    task: ids.checkoutAcme,
    state: 'failed',
    pinned: true,
    ago: 40,
  });
  runs.acmeRetry = await run({
    project: p.commerceProject,
    task: ids.checkoutAcme,
    state: 'succeeded',
    pinned: true,
    ago: 20,
  });
  runs.globexFailed = await run({
    company: ids.globex,
    project: ids.globexProject,
    task: ids.checkoutGlobex,
    agent: ids.globexAgent,
    state: 'failed',
    pinned: true,
    ago: 30,
  });

  // Renamed after its run pinned the brief.
  ids.renamed = await task(p.analyticsProject, 'Old metrics rollup');
  runs.renamed = await run({
    project: p.analyticsProject,
    task: ids.renamed,
    state: 'failed',
    pinned: true,
    ago: 50,
  });
  await db.su.query(`UPDATE tasks SET title = 'Revenue rollup v2' WHERE id = $1`, [ids.renamed]);

  // A legacy run without a pinned brief.
  ids.legacy = await task(p.analyticsProject, 'Legacy export sweep');
  runs.legacy = await run({
    project: p.analyticsProject,
    task: ids.legacy,
    state: 'failed',
    pinned: false,
    ago: 400,
  });

  // Seven failed runs ending at one instant, across both companies: ties order by id.
  ids.tied = await task(p.commerceProject, 'Nightly reindex');
  ids.tiedGlobex = await task(ids.globexProject, 'Nightly reindex');
  for (let i = 0; i < 7; i++)
    tied.push(
      await run({
        company: i % 2 ? ids.globex : p.company,
        project: i % 2 ? ids.globexProject : p.commerceProject,
        task: i % 2 ? ids.tiedGlobex : ids.tied,
        agent: i % 2 ? ids.globexAgent : ids.agent,
        state: 'failed',
        pinned: true,
        ago: 200,
      }),
    );
  await db.su.query(
    `UPDATE agent_runs SET ended_at = date_trunc('seconds', now()) - interval '200 minutes'
      WHERE id = ANY($1::uuid[])`,
    [tied],
  );

  // Another tenant's failed run with the same title.
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  ids.bobProject = bp.commerceProject;
  const bobAgent = await agent(bobTenant, bp.company, ids.bob, 'Bobbie');
  const bobTask = await task(bp.commerceProject, 'Fix checkout flow', bobTenant, bob);
  runs.bob = await run({
    tenant: bobTenant,
    company: bp.company,
    project: bp.commerceProject,
    task: bobTask,
    agent: bobAgent,
    by: ids.bob,
    state: 'failed',
    pinned: true,
    ago: 1,
  });
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run finder across projects (ADR-0146)', () => {
  it('finds failed attempts at identically named tasks in two companies, told apart', async () => {
    const page = await ok(alice, { q: 'checkout flow', state: 'failed' });
    // Same tier; the more recent (Globex, 30 min ago) before Acme (40 min ago).
    expect(idsOf(page)).toEqual([runs.globexFailed, runs.acmeFailed]);
    const [globex, acme] = page.items;
    expect(globex).toMatchObject({
      kind: 'run',
      title: 'Run of Fix checkout flow',
      match: 'contains',
      context: { companyId: ids.globex, companyName: 'Globex', projectName: 'Commerce' },
      run: { state: 'failed', agentName: 'Gale', titleSource: 'brief' },
    });
    expect(acme).toMatchObject({
      context: { companyId: p.company, companyName: 'Acme', projectId: p.commerceProject },
      run: { state: 'failed', agentName: 'Devi' },
    });
    expect(acme!.run!.queuedAt).toBeTruthy();
    // Without a state, the successful retry is listed too; an auditor finds the same.
    expect(idsOf(await ok(alice, { q: 'Fix checkout flow' }))).toEqual([
      runs.acmeRetry,
      runs.globexFailed,
      runs.acmeFailed,
    ]);
    expect(idsOf(await ok(carol, { q: 'Fix checkout flow' }))).toEqual([
      runs.acmeRetry,
      runs.globexFailed,
      runs.acmeFailed,
    ]);
    // Kept to one recorded project.
    expect(idsOf(await ok(alice, { q: 'checkout flow', projectId: ids.globexProject }))).toEqual([
      runs.globexFailed,
    ]);
    expect(
      idsOf(await ok(alice, { q: 'checkout', state: 'succeeded', projectId: p.commerceProject })),
    ).toEqual([runs.acmeRetry]);
  });

  it('finds a renamed task’s run by either title, and a legacy run by the current title', async () => {
    for (const q of ['Old metrics', 'Revenue rollup']) {
      const page = await ok(alice, { q });
      expect(idsOf(page)).toEqual([runs.renamed]);
      expect(page.items[0]).toMatchObject({
        title: 'Run of Old metrics rollup',
        match: 'prefix',
        run: { titleSource: 'brief', taskTitle: 'Revenue rollup v2' },
      });
    }
    const legacy = await ok(alice, { q: 'export sweep', state: 'failed' });
    expect(idsOf(legacy)).toEqual([runs.legacy]);
    expect(legacy.items[0]!.run).toMatchObject({
      titleSource: 'task',
      taskTitle: 'Legacy export sweep',
    });
  });

  it('lists by state alone, paging deterministically through tied timestamps', async () => {
    const expected = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state = 'failed'
          ORDER BY coalesce(ended_at, started_at, created_at) DESC, id DESC`,
        [tenant],
      )
    ).rows.map((r) => r.id);
    expect(expected).toHaveLength(11);
    const seen = await all(alice, { state: 'failed', limit: '2' });
    expect(seen.map((i) => i.id)).toEqual(expected);
    expect(seen.every((i) => i.match === 'state' && i.run?.state === 'failed')).toBe(true);
    // The tied block is in id order, descending, with no duplicates or gaps.
    const block = seen.map((i) => i.id).filter((id) => tied.includes(id));
    expect(block).toEqual([...tied].sort().reverse());
    // Another tenant's run never appears.
    expect(seen.map((i) => i.id)).not.toContain(runs.bob);
    // Kept to a project, before paging.
    const globex = await all(alice, { state: 'failed', projectId: ids.globexProject, limit: '2' });
    expect(globex.every((i) => i.context.projectId === ids.globexProject)).toBe(true);
    expect(globex).toHaveLength(4);
  });

  it('binds the cursor to tenant, reader, text, state and project', async () => {
    const first = await ok(alice, { state: 'failed', limit: '2' });
    const cursor = first.nextCursor!;
    expect(cursor).toBeTruthy();
    for (const changed of [
      { state: 'succeeded' },
      { state: 'failed', q: 'Nightly' },
      { state: 'failed', projectId: p.commerceProject },
    ]) {
      const r = await find(alice, { limit: '2', ...changed, cursor }).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    // Another reader of the same tenant cannot replay it.
    const r = await find(carol, { state: 'failed', limit: '2', cursor }).expect(400);
    expect(r.body.code).toBe('invalid_cursor');
    // A tampered cursor is refused.
    await find(alice, { state: 'failed', limit: '2', cursor: `${cursor}x` }).expect(400);
    // The same search continues.
    const next = await ok(alice, { state: 'failed', limit: '2', cursor });
    expect(idsOf(next)).not.toEqual(idsOf(first));
  });

  it('excludes other tenants and refuses outsiders, foreign projects and empty searches', async () => {
    expect(idsOf(await ok(alice, { q: 'checkout flow' }))).not.toContain(runs.bob);
    expect(idsOf(await ok(bob, { q: 'checkout flow' }, bobTenant))).toEqual([runs.bob]);
    // No membership in this tenant.
    await find(bob, { q: 'checkout flow' }).expect(404);
    for (const projectId of [ids.bobProject!, randomUUID()]) {
      const r = await find(alice, { q: 'checkout flow', projectId }).expect(404);
      expect(r.body.code).toBe('not_found');
    }
    for (const query of [
      {},
      { q: ' ' },
      { q: 'x' },
      { q: 'x', state: 'failed' },
      { state: 'exploded' },
      { q: 'checkout', kind: 'run' },
      { q: 'checkout', projectId: 'not-a-uuid' },
    ]) {
      const r = await find(alice, query).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
  });

  it('leaves the ordinary palette search as it was', async () => {
    // Tenant-wide, title text still finds the tasks and no run; a state filter still needs a
    // project and kind=run.
    const mixed = SearchPage.parse(
      (await alice.get(`/v1/tenants/${tenant}/search?q=Fix+checkout+flow&limit=25`).expect(200))
        .body,
    );
    expect(mixed.items.filter((i) => i.kind === 'run')).toEqual([]);
    expect(
      mixed.items
        .filter((i) => i.kind === 'task')
        .map((i) => i.id)
        .sort(),
    ).toEqual([ids.checkoutAcme, ids.checkoutGlobex].sort());
    expect(mixed.items.every((i) => i.kind !== 'plan_draft')).toBe(true);
    await alice.get(`/v1/tenants/${tenant}/search?q=checkout&kind=run&runState=failed`).expect(400);
    // In a project the run search is unchanged; a run id still works tenant-wide.
    const scoped = SearchPage.parse(
      (
        await alice
          .get(
            `/v1/tenants/${tenant}/search?q=checkout+flow&kind=run&projectId=${p.commerceProject}`,
          )
          .expect(200)
      ).body,
    );
    expect(idsOf(scoped)).toEqual([runs.acmeRetry, runs.acmeFailed]);
    const byId = SearchPage.parse(
      (await alice.get(`/v1/tenants/${tenant}/search?q=${runs.globexFailed}`).expect(200)).body,
    );
    expect(byId.items.map((i) => [i.kind, i.id])).toEqual([['run', runs.globexFailed]]);
  });
});
