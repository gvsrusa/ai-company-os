import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlanDraft, PlanDraftList, SearchPage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0146: plan drafts are found in the tenant search (`kind=plan_draft`) by their objective's
 * title (as snapshotted and as it is now), a proposed task's title, or their exact id; one result
 * per draft, resolved from the draft's own row, under the detail endpoint's read. Title text finds
 * drafts only when asked for; an exact draft id is found in the mixed search too. Drafts are
 * arranged as stored rows (superuser); every read is a real Keycloak user under RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor (company.read)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
const ids: Record<string, string> = {};

type Page = ReturnType<typeof SearchPage.parse>;
const search = (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  c
    .at(native.publicUrl)
    .get(`/v1/tenants/${t}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`);
const drafts = async (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  SearchPage.parse((await search(c, q, { kind: 'plan_draft', ...extra }, t).expect(200)).body);
const idsOf = (page: Page) => page.items.map((i) => i.id);

interface DraftSpec {
  tenant?: string;
  company?: string;
  objective: string;
  objectiveTitle: string;
  project: string;
  agent: string;
  by: string;
  status: 'ready' | 'failed' | 'applied' | 'generating';
  retryOf?: string;
  /** Minutes before now it was created. */
  ago: number;
  tasks?: string[];
  arranged?: { id: string; timestamp: string };
}
async function draft(s: DraftSpec): Promise<string> {
  const t = s.tenant ?? tenant;
  // Arranged as generation records it: proposed tasks are written while generating.
  const id = (
    await db.su.query<{ id: string }>(
      `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
         objective_description, project_id, project_name, agent_id, agent_version, planner_name,
         planner_instructions, model_routes, limits, status, planning_run_id, retry_of,
         dispatch_deadline, created_by, updated_by, created_at, updated_at, id)
       VALUES ($1,$2,$3,1,$4,'',$5,'Snapshot name',$6,1,'Pia Planner','Plan.',ARRAY['test:scripted'],
         '{"maxTotalTokens":1000,"maxCostMicros":1000,"maxDurationSeconds":60}','generating',
         gen_random_uuid(), $7, now() + interval '1 hour', $8, $8, now() - make_interval(mins => $9),
         coalesce($10::timestamptz, now() - make_interval(mins => $9)), coalesce($11::uuid,gen_random_uuid()))
       RETURNING id`,
      [
        t,
        s.company ?? p.company,
        s.objective,
        s.objectiveTitle,
        s.project,
        s.agent,
        s.retryOf ?? null,
        s.by,
        s.ago,
        s.arranged?.timestamp ?? null,
        s.arranged?.id ?? null,
      ],
    )
  ).rows[0]!.id;
  for (const [i, title] of (s.tasks ?? []).entries())
    await db.su.query(
      `INSERT INTO plan_draft_tasks (tenant_id, company_id, draft_id, key, position, title, description)
       VALUES ($1,$2,$3,$4,$5,$6,'zebrawombat secret description')`,
      [t, s.company ?? p.company, id, `t${i}`, i, title],
    );
  const at = `now() - make_interval(mins => $2)`;
  if (s.status === 'failed')
    await db.su.query(
      `UPDATE plan_drafts SET status = 'failed', failure_reason = 'planner returned no tasks',
         updated_at = ${at} WHERE id = $1`,
      [id, s.ago],
    );
  if (s.status === 'ready' || s.status === 'applied')
    await db.su.query(
      `UPDATE plan_drafts SET status = 'ready', generated_at = ${at}, updated_at = ${at}
        WHERE id = $1`,
      [id, s.ago],
    );
  if (s.status === 'applied')
    await db.su.query(
      `UPDATE plan_drafts SET status = 'applied', applied_at = ${at}, applied_by = $3,
         updated_at = ${at} WHERE id = $1`,
      [id, s.ago, s.by],
    );
  return id;
}

async function agent(t: string, company: string, by: string, name: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,$3,$4,'Planner','x',$5,ARRAY['test:scripted'],$6) RETURNING id`,
      [t, company, name.toLowerCase(), name, `sha256:${'a'.repeat(64)}`, by],
    )
  ).rows[0]!.id;
}

const objective = async (c: ApiClient, company: string, title: string, t = tenant) =>
  (await c.post(`/v1/companies/${company}/objectives`, { title }, { 'X-Tenant-Id': t }).expect(201))
    .body.id as string;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'draft-search');
  bobTenant = await createTenant(bob, 'draft-search-other');
  const inv = (
    await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)
  ).body as { code: string };
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  ids.agent = await agent(tenant, p.company, ids.alice, 'Pia');

  // One objective with 51 drafts: the oldest holds the distinctive proposed task.
  ids.history = await objective(alice, p.company, 'Ship order history');
  ids.old = await draft({
    objective: ids.history,
    objectiveTitle: 'Ship order history',
    project: p.commerceProject,
    agent: ids.agent,
    by: ids.alice,
    status: 'ready',
    ago: 10_000,
    tasks: ['Backfill legacy invoices table', 'Add invoices API pagination', 'Invoices UI list'],
  });
  for (let i = 0; i < 50; i++)
    await draft({
      objective: ids.history,
      objectiveTitle: 'Ship order history',
      project: p.commerceProject,
      agent: ids.agent,
      by: ids.alice,
      status: 'failed',
      ago: 100 + i,
    });

  // A failed generation with no tasks, and its retry.
  ids.loyalty = await objective(alice, p.company, 'Launch loyalty points');
  ids.failed = await draft({
    objective: ids.loyalty,
    objectiveTitle: 'Launch loyalty points',
    project: p.analyticsProject,
    agent: ids.agent,
    by: ids.alice,
    status: 'failed',
    ago: 60,
  });
  ids.retry = await draft({
    objective: ids.loyalty,
    objectiveTitle: 'Launch loyalty points',
    project: p.analyticsProject,
    agent: ids.agent,
    by: ids.alice,
    status: 'ready',
    retryOf: ids.failed,
    ago: 30,
    tasks: ['Points ledger schema'],
  });
  // The objective is renamed after both drafts snapshotted it.
  await db.su.query(`UPDATE objectives SET title = 'Loyalty rewards v2' WHERE id = $1`, [
    ids.loyalty,
  ]);

  // LIKE metacharacters in a proposed task title.
  ids.metaObjective = await objective(alice, p.company, 'Canary rollouts');
  ids.meta = await draft({
    objective: ids.metaObjective,
    objectiveTitle: 'Canary rollouts',
    project: p.commerceProject,
    agent: ids.agent,
    by: ids.alice,
    status: 'applied',
    ago: 5,
    tasks: ['Rollout 50%_canary', 'Rollout 50XYcanary gate'],
  });

  // Another tenant's draft with the same words.
  const bp = await seedPortfolio(bob, bobTenant, 'other');
  const bobAgent = await agent(bobTenant, bp.company, ids.bob, 'Bobbie');
  const bobObjective = await objective(bob, bp.company, 'Ship order history', bobTenant);
  ids.bobDraft = await draft({
    tenant: bobTenant,
    company: bp.company,
    objective: bobObjective,
    objectiveTitle: 'Ship order history',
    project: bp.commerceProject,
    agent: bobAgent,
    by: ids.bob,
    status: 'ready',
    ago: 1,
    tasks: ['Backfill legacy invoices table'],
  });
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('plan draft search (ADR-0146)', () => {
  it('finds draft 51 by a proposed task title, once, and it opens on its objective', async () => {
    const h = { 'X-Tenant-Id': tenant };
    const list = PlanDraftList.parse(
      (await alice.get(`/v1/objectives/${ids.history}/plan-drafts`, h).expect(200)).body,
    );
    expect(list.items).toHaveLength(50);
    expect(list.items.map((d) => d.id)).not.toContain(ids.old);

    // "invoices" matches two (three) of its proposed tasks: one result for the draft.
    const page = await drafts(alice, 'invoices');
    expect(idsOf(page)).toEqual([ids.old]);
    expect(page.items[0]).toMatchObject({
      kind: 'plan_draft',
      title: 'Plan: Ship order history',
      // The best-ranked of its matching tasks stands for it: "Invoices UI list" starts with q.
      match: 'prefix',
      identifier: null,
      context: {
        companyId: p.company,
        companyName: 'Acme',
        projectId: p.commerceProject,
        projectName: 'Commerce',
      },
      planDraft: {
        objectiveId: ids.history,
        objectiveTitle: 'Ship order history',
        status: 'ready',
        plannerName: 'Pia Planner',
        retryOf: null,
        replacedBy: null,
        taskCount: 3,
        field: 'task',
        taskTitle: 'Invoices UI list',
      },
    });
    // A better-ranked task title stands for the draft.
    expect((await drafts(alice, 'Invoices UI list')).items[0]).toMatchObject({
      match: 'exact',
      planDraft: { field: 'task', taskTitle: 'Invoices UI list' },
    });
    // The result opens: the detail read finds it, and it belongs to that objective.
    const d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${ids.old}`, h).expect(200)).body);
    expect(d.objectiveId).toBe(ids.history);
    // An auditor (company.read, the detail endpoint's read) finds it too.
    expect(idsOf(await drafts(carol, 'invoices'))).toEqual([ids.old]);
    // Descriptions are not searched.
    expect((await drafts(alice, 'zebrawombat')).items).toEqual([]);
  });

  it('finds by objective title, snapshotted or current, keeping a failed attempt and its retry apart', async () => {
    for (const q of ['Launch loyalty', 'Loyalty rewards']) {
      const page = await drafts(alice, q);
      expect(idsOf(page)).toEqual([ids.retry, ids.failed]);
      const [retry, failed] = page.items;
      expect(retry!.planDraft).toMatchObject({
        status: 'ready',
        retryOf: ids.failed,
        replacedBy: null,
        objectiveTitle: 'Loyalty rewards v2',
        field: 'objective',
        taskTitle: null,
      });
      expect(failed!.planDraft).toMatchObject({
        status: 'failed',
        retryOf: null,
        replacedBy: ids.retry,
        taskCount: 0,
        field: 'objective',
      });
      expect(failed!.context.projectId).toBe(p.analyticsProject);
    }
    // The failed draft with no proposed tasks is found by its exact id, too.
    const byId = await drafts(alice, ids.failed!);
    expect(byId.items).toHaveLength(1);
    expect(byId.items[0]).toMatchObject({
      id: ids.failed,
      match: 'exact',
      identifier: 'id',
      planDraft: { field: 'id', status: 'failed' },
    });
    expect(idsOf(await drafts(alice, ids.failed!.toUpperCase()))).toEqual([ids.failed]);
  });

  it('treats LIKE metacharacters literally', async () => {
    expect(idsOf(await drafts(alice, '50%_c'))).toEqual([ids.meta]);
    expect((await drafts(alice, '50%_c')).items[0]!.planDraft).toMatchObject({
      status: 'applied',
      taskTitle: 'Rollout 50%_canary',
    });
    expect((await drafts(alice, '__')).items).toEqual([]);
  });

  it('pages one objective’s drafts deterministically', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await drafts(alice, 'Ship order history', {
        limit: '20',
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(51);
    expect(new Set(seen).size).toBe(51);
    expect(seen).not.toContain(ids.bobDraft);
    const first = await drafts(alice, 'Ship order history', { limit: '20' });
    // The cursor is bound to the kind and the text.
    await search(alice, 'Ship order', { kind: 'plan_draft', cursor: first.nextCursor! }).expect(
      400,
    );
    await search(alice, 'Ship order history', { kind: 'task', cursor: first.nextCursor! }).expect(
      400,
    );
  });

  it('keeps sub-millisecond database order across a one-row page boundary', async () => {
    const title = 'Microsecond pagination regression';
    const orderedIds = [randomUUID(), randomUUID()].sort();
    // Newer row has the smaller ID. Sorting the two rows at JS Date precision
    // would promote the older lookahead row, then return it again on page two.
    for (const [id, fraction] of [
      [orderedIds[0]!, '000900'],
      [orderedIds[1]!, '000100'],
    ] as const) {
      const obj = await objective(alice, p.company, title);
      await draft({
        objective: obj,
        objectiveTitle: title,
        project: p.commerceProject,
        agent: ids.agent!,
        by: ids.alice!,
        status: 'generating',
        ago: 0,
        arranged: { id, timestamp: '2026-01-01T00:00:00.' + fraction + 'Z' },
      });
    }
    const first = await drafts(alice, title, { limit: '1' });
    expect(idsOf(first)).toEqual([orderedIds[0]]);
    const second = await drafts(alice, title, { limit: '1', cursor: first.nextCursor! });
    expect(idsOf(second)).toEqual([orderedIds[1]]);
    expect(second.nextCursor).toBeNull();
  });

  it('keeps the mixed search as it was, except that an exact draft id is found', async () => {
    const mixed = SearchPage.parse((await search(alice, 'Ship order history').expect(200)).body);
    expect(mixed.items.map((i) => [i.kind, i.id])).toEqual([['objective', ids.history]]);
    const byId = SearchPage.parse((await search(alice, ids.old!).expect(200)).body);
    expect(byId.items.map((i) => [i.kind, i.id])).toEqual([['plan_draft', ids.old]]);
    // Project-scoped searches do not take plan drafts.
    const r = await search(alice, 'invoices', {
      kind: 'plan_draft',
      projectId: p.commerceProject,
    }).expect(400);
    expect(r.body.code).toBe('validation_failed');
  });

  it('refuses a foreign draft id and outsiders', async () => {
    expect((await drafts(alice, ids.bobDraft!)).items).toEqual([]);
    expect((await search(alice, ids.bobDraft!).expect(200)).body.items).toEqual([]);
    expect(idsOf(await drafts(alice, 'Backfill legacy invoices'))).toEqual([ids.old]);
    await alice.get(`/v1/plan-drafts/${ids.bobDraft}`, { 'X-Tenant-Id': tenant }).expect(404);
    // Bob finds his own, never alice's.
    expect(idsOf(await drafts(bob, 'Backfill legacy invoices', {}, bobTenant))).toEqual([
      ids.bobDraft,
    ]);
    expect((await drafts(bob, ids.old!, {}, bobTenant)).items).toEqual([]);
    // No membership in this tenant.
    await search(bob, 'invoices', { kind: 'plan_draft' }).expect(404);
    // An unknown id is simply not found.
    expect((await drafts(alice, randomUUID())).items).toEqual([]);
  });
});
