import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0140: within one project, the tenant search finds agent runs by their task's title (the
 * title the run pinned in its brief, or the current title), with an optional recorded-state
 * filter, both applied before ranking, per-kind caps and paging and bound to the cursor. Exact
 * run ids still work tenant-wide; prompts, output and brief descriptions are never searched.
 * Runs are arranged as stored rows (superuser); every read is a real Keycloak user under RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};
const runs: Record<string, string> = {};

type Page = ReturnType<typeof SearchPage.parse>;
const search = (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  c
    .at(native.publicUrl)
    .get(`/v1/tenants/${t}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`);
const ok = async (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  SearchPage.parse((await search(c, q, extra, t).expect(200)).body);
const runIds = (page: Page) => page.items.filter((i) => i.kind === 'run').map((i) => i.id);

const task = async (project: string, title: string) =>
  Task.parse(
    (
      await alice
        .post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': tenant })
        .expect(201)
    ).body,
  ).id;

interface RunSpec {
  tenant?: string;
  company?: string;
  project: string;
  task: string;
  agent?: string;
  by?: string;
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  /** The task's brief is pinned at insert (as the runtime does); false = a legacy run. */
  pinned: boolean;
  /** Minutes before now the run ended (or was queued, when not ended). */
  ago: number;
  output?: string;
}
const OUTCOME = { succeeded: 'completed_unverified', failed: 'failed', cancelled: 'cancelled' };
/** Arrange a run as the runtime would have recorded it (stored rows only). */
async function run(s: RunSpec) {
  const ended = s.state === 'succeeded' || s.state === 'failed' || s.state === 'cancelled';
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, output, brief_snapshot, instructions_snapshot, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               $9,$10,$11,CASE WHEN $12 THEN agent_run_brief($4) END,NULL,
               now() - make_interval(mins => $13 + 2),
               CASE WHEN $9 = 'queued' THEN NULL ELSE now() - make_interval(mins => $13 + 1) END,
               CASE WHEN $14 THEN now() - make_interval(mins => $13) ELSE NULL END)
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
        s.output ?? null,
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
  tenant = await createTenant(alice, 'run-search');
  bobTenant = await createTenant(bob, 'run-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  ids.agent = await agent(tenant, p.company, ids.alice, 'Devi');
  ids.agent2 = await agent(tenant, p.company, ids.alice, 'Quinn');

  // A failed first attempt and a successful retry at one task, by different employees.
  ids.checkout = await task(p.commerceProject, 'Migrate checkout schema');
  // Private brief text the pinned brief carries: never searched.
  await db.su.query(
    `UPDATE tasks SET description = 'Confidential plan: zebrawombat rollout.',
                      acceptance_criteria = '["zebrawombat passes"]'::jsonb WHERE id = $1`,
    [ids.checkout],
  );
  runs.first = await run({
    project: p.commerceProject,
    task: ids.checkout,
    state: 'failed',
    pinned: true,
    ago: 60,
    output: 'zebrawombat',
  });
  runs.retry = await run({
    project: p.commerceProject,
    task: ids.checkout,
    agent: ids.agent2,
    state: 'succeeded',
    pinned: true,
    ago: 10,
  });

  // A task renamed after its run pinned the brief.
  ids.renamed = await task(p.commerceProject, 'Old billing export');
  runs.renamed = await run({
    project: p.commerceProject,
    task: ids.renamed,
    state: 'failed',
    pinned: true,
    ago: 30,
  });
  await db.su.query(`UPDATE tasks SET title = 'Invoice export v2' WHERE id = $1`, [ids.renamed]);

  // A legacy run queued before briefs were pinned.
  ids.legacy = await task(p.commerceProject, 'Legacy cache warmup');
  runs.legacy = await run({
    project: p.commerceProject,
    task: ids.legacy,
    state: 'cancelled',
    pinned: false,
    ago: 300,
  });

  // Identical task titles in two projects.
  ids.ledgerC = await task(p.commerceProject, 'Reconcile ledger totals');
  ids.ledgerA = await task(p.analyticsProject, 'Reconcile ledger totals');
  runs.ledgerC = await run({
    project: p.commerceProject,
    task: ids.ledgerC,
    state: 'failed',
    pinned: true,
    ago: 5,
  });
  runs.ledgerA = await run({
    project: p.analyticsProject,
    task: ids.ledgerA,
    state: 'failed',
    pinned: true,
    ago: 6,
  });

  // LIKE metacharacters in titles.
  ids.meta = await task(p.commerceProject, 'Rollout 50%_canary');
  ids.metaLookalike = await task(p.commerceProject, 'Rollout 50XYcanary');
  runs.meta = await run({
    project: p.commerceProject,
    task: ids.meta,
    state: 'succeeded',
    pinned: true,
    ago: 20,
  });
  runs.metaLookalike = await run({
    project: p.commerceProject,
    task: ids.metaLookalike,
    state: 'succeeded',
    pinned: true,
    ago: 21,
  });

  // Six newer matching runs in Commerce, one older in Analytics (behind the per-kind cap).
  ids.nightlyC = await task(p.commerceProject, 'Nightly sync');
  ids.nightlyA = await task(p.analyticsProject, 'Nightly sync');
  const nightly: string[] = [];
  for (let i = 0; i < 6; i++)
    nightly.push(
      await run({
        project: p.commerceProject,
        task: ids.nightlyC,
        state: i % 2 ? 'failed' : 'succeeded',
        pinned: true,
        ago: 100,
      }),
    );
  runs.nightlyC = nightly.join(',');
  runs.nightlyA = await run({
    project: p.analyticsProject,
    task: ids.nightlyA,
    state: 'failed',
    pinned: true,
    ago: 500,
  });
  // All six Commerce runs end at one instant: ties order by id.
  await db.su.query(
    `UPDATE agent_runs SET ended_at = date_trunc('seconds', now()) - interval '100 minutes'
      WHERE id = ANY($1::uuid[])`,
    [nightly],
  );

  // Another tenant's run with the same title.
  const bobAgent = await agent(bobTenant, bp.company, ids.bob, 'Bobbie');
  const bobTask = (
    await bob
      .post(
        `/v1/projects/${bp.commerceProject}/tasks`,
        { title: 'Migrate checkout schema' },
        { 'X-Tenant-Id': bobTenant },
      )
      .expect(201)
  ).body.id as string;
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
  ids.bobProject = bp.commerceProject;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run search by task title within a project (ADR-0140)', () => {
  it('finds a failed first attempt beside a successful retry, then filters to the failure', async () => {
    const both = await ok(alice, 'checkout schema', { projectId: p.commerceProject, kind: 'run' });
    // Same title tier; the more recent retry first.
    expect(both.items.map((i) => i.id)).toEqual([runs.retry, runs.first]);
    const [retry, first] = both.items;
    expect(first).toMatchObject({
      kind: 'run',
      title: 'Run of Migrate checkout schema',
      match: 'contains',
      identifier: null,
      context: { projectId: p.commerceProject, companyId: p.company },
      run: {
        state: 'failed',
        outcome: 'failed',
        taskId: ids.checkout,
        taskTitle: 'Migrate checkout schema',
        titleSource: 'brief',
        agentId: ids.agent,
        agentName: 'Devi',
      },
    });
    expect(retry!.run).toMatchObject({
      state: 'succeeded',
      outcome: 'completed_unverified',
      agentName: 'Quinn',
    });
    expect(first!.run!.endedAt).not.toBeNull();
    expect(Date.parse(first!.run!.queuedAt)).toBeLessThan(Date.parse(first!.run!.endedAt!));
    expect(first!.updatedAt).toBe(first!.run!.endedAt);

    const failed = await ok(alice, 'checkout schema', {
      projectId: p.commerceProject,
      kind: 'run',
      runState: 'failed',
    });
    expect(runIds(failed)).toEqual([runs.first]);
    expect(
      runIds(
        await ok(alice, 'checkout schema', {
          projectId: p.commerceProject,
          kind: 'run',
          runState: 'running',
        }),
      ),
    ).toEqual([]);

    // With no kind, a project search lists the runs beside their task.
    const mixed = await ok(alice, 'Migrate checkout schema', { projectId: p.commerceProject });
    expect(runIds(mixed)).toEqual([runs.retry, runs.first]);
    expect(mixed.items.find((i) => i.kind === 'task')?.id).toBe(ids.checkout);
    expect(mixed.items.filter((i) => i.kind === 'run').every((i) => i.match === 'exact')).toBe(
      true,
    );
    // An auditor (run.read) finds them too.
    expect(
      runIds(await ok(carol, 'checkout schema', { projectId: p.commerceProject, kind: 'run' })),
    ).toEqual([runs.retry, runs.first]);
  });

  it('finds a renamed task’s run by either title and labels the pinned brief as the source', async () => {
    for (const q of ['Old billing', 'Invoice export']) {
      const page = await ok(alice, q, { projectId: p.commerceProject, kind: 'run' });
      expect(page.items.map((i) => i.id)).toEqual([runs.renamed]);
      expect(page.items[0]).toMatchObject({
        title: 'Run of Old billing export',
        match: 'prefix',
        run: { titleSource: 'brief', taskTitle: 'Invoice export v2', taskId: ids.renamed },
      });
    }
  });

  it('labels a legacy run without a pinned brief as titled by the current task', async () => {
    const page = await ok(alice, 'legacy cache', { projectId: p.commerceProject, kind: 'run' });
    expect(page.items.map((i) => i.id)).toEqual([runs.legacy]);
    expect(page.items[0]).toMatchObject({
      title: 'Run of Legacy cache warmup',
      run: { titleSource: 'task', taskTitle: 'Legacy cache warmup', state: 'cancelled' },
    });
  });

  it('keeps identical task titles to the selected project', async () => {
    const c = await ok(alice, 'Reconcile ledger totals', {
      projectId: p.commerceProject,
      kind: 'run',
    });
    expect(c.items.map((i) => i.id)).toEqual([runs.ledgerC]);
    expect(c.items[0]).toMatchObject({ match: 'exact', context: { projectId: p.commerceProject } });
    const a = await ok(alice, 'Reconcile ledger totals', { projectId: p.analyticsProject });
    expect(runIds(a)).toEqual([runs.ledgerA]);
    expect(a.items.every((i) => i.context.projectId === p.analyticsProject)).toBe(true);
  });

  it('treats LIKE metacharacters literally', async () => {
    const page = await ok(alice, '50%_c', { projectId: p.commerceProject, kind: 'run' });
    expect(page.items.map((i) => i.id)).toEqual([runs.meta]);
    expect(runIds(await ok(alice, '%_', { projectId: p.commerceProject, kind: 'run' }))).toEqual([
      runs.meta,
    ]);
    expect(runIds(await ok(alice, '__', { projectId: p.commerceProject, kind: 'run' }))).toEqual(
      [],
    );
  });

  it('applies project and state before the per-kind cap, and pages deterministically', async () => {
    const commerce = runs.nightlyC!.split(',');
    // Tenant-wide, runs stay identifier-only: title text finds no run.
    expect(runIds(await ok(alice, 'Nightly sync'))).toEqual([]);
    // In Commerce the cap of five fills with its own runs; Analytics' older one is not there.
    const capped = runIds(await ok(alice, 'Nightly sync', { projectId: p.commerceProject }));
    expect(capped).toHaveLength(5);
    expect(capped).not.toContain(runs.nightlyA);
    // Kept to Analytics first, the run behind that cap is found.
    expect(runIds(await ok(alice, 'Nightly sync', { projectId: p.analyticsProject }))).toEqual([
      runs.nightlyA,
    ]);

    // Paging: equal end times order by id, descending; no duplicates or gaps.
    const q = { projectId: p.commerceProject, kind: 'run', limit: '2' };
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: Page | null = null;
    do {
      const page: Page = await ok(alice, 'Nightly sync', {
        ...q,
        ...(cursor ? { cursor } : {}),
      });
      first ??= page;
      seen.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([...commerce].sort().reverse());

    // The cursor is bound to the project and the state.
    const next = first!.nextCursor!;
    for (const extra of [
      { projectId: p.analyticsProject },
      { runState: 'failed' },
      { kind: 'task' },
    ]) {
      const r = await search(alice, 'Nightly sync', { ...q, ...extra, cursor: next }).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }

    // A state filter is applied before paging: three failed runs, in two pages.
    const failed: string[] = [];
    cursor = null;
    do {
      const page: Page = await ok(alice, 'Nightly sync', {
        ...q,
        runState: 'failed',
        ...(cursor ? { cursor } : {}),
      });
      failed.push(...page.items.map((i) => i.id));
      expect(page.items.every((i) => i.run?.state === 'failed')).toBe(true);
      cursor = page.nextCursor;
    } while (cursor);
    expect(failed).toHaveLength(3);
    expect(new Set(failed).size).toBe(3);
    // Another state's cursor is not accepted for this one.
    const failedPage = await ok(alice, 'Nightly sync', { ...q, runState: 'failed' });
    await search(alice, 'Nightly sync', {
      ...q,
      runState: 'succeeded',
      cursor: failedPage.nextCursor!,
    }).expect(400);
  });

  it('does not search prompts, output or the brief’s description', async () => {
    expect(runIds(await ok(alice, 'zebrawombat', { projectId: p.commerceProject }))).toEqual([]);
    expect(
      (await ok(alice, 'zebrawombat', { projectId: p.commerceProject, kind: 'run' })).items,
    ).toEqual([]);
  });

  it('still finds a run by its exact id, and a foreign id reveals nothing', async () => {
    const wide = await ok(alice, runs.first!);
    expect(wide.items.map((i) => [i.kind, i.id])).toEqual([['run', runs.first]]);
    expect(wide.items[0]).toMatchObject({
      identifier: 'id',
      match: 'exact',
      title: 'Run of Migrate checkout schema',
      run: { state: 'failed', titleSource: 'brief' },
    });
    expect(runIds(await ok(alice, runs.first!.toUpperCase(), { kind: 'run' }))).toEqual([
      runs.first,
    ]);
    // Kept to its own project only.
    expect(runIds(await ok(alice, runs.first!, { projectId: p.commerceProject }))).toEqual([
      runs.first,
    ]);
    expect((await ok(alice, runs.first!, { projectId: p.analyticsProject })).items).toEqual([]);
    // Another tenant's run id, and its title, find nothing here.
    expect((await ok(alice, runs.bob!)).items).toEqual([]);
    expect((await ok(alice, runs.bob!, { kind: 'run' })).items).toEqual([]);
    expect(
      runIds(await ok(alice, 'checkout schema', { projectId: p.commerceProject, kind: 'run' })),
    ).not.toContain(runs.bob);
    // Bob finds his own run in his tenant, never alice's.
    expect(runIds(await ok(bob, runs.bob!, {}, bobTenant))).toEqual([runs.bob]);
    expect((await ok(bob, runs.first!, {}, bobTenant)).items).toEqual([]);
  });

  it('refuses outsiders, foreign projects and misplaced filters', async () => {
    // No membership in this tenant.
    await search(bob, 'checkout schema', { projectId: p.commerceProject, kind: 'run' }).expect(404);
    // Another tenant's project, or an unknown one, is not found under this tenant.
    for (const projectId of [ids.bobProject!, randomUUID()]) {
      const r = await search(alice, 'checkout schema', { projectId, kind: 'run' }).expect(404);
      expect(r.body.code).toBe('not_found');
    }
    for (const extra of [
      { runState: 'failed' },
      { runState: 'failed', kind: 'run' },
      { runState: 'failed', projectId: p.commerceProject },
      { runState: 'failed', projectId: p.commerceProject, kind: 'task' },
      { runState: 'exploded', projectId: p.commerceProject, kind: 'run' },
    ]) {
      const r = await search(alice, 'checkout schema', extra).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
  });
});
