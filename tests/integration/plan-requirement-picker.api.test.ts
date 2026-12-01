import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  Project,
  ProjectRequirementSearchPage,
  Requirement,
  SearchPage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0108: the plan form's requirement picker searches one project's requirements by key or
 * statement, with project and status applied before ranking and paging and bound to the signed
 * cursor, so an agreed requirement after 500 earlier records is found and planned against, a key
 * shared by two projects resolves per project, and a cursor cannot be replayed under another
 * project, status or query. The tenant search exposes the same project and status scope. Draft
 * creation still refuses a requirement superseded after it was chosen. Real Keycloak users and
 * PostgreSQL with RLS; no planning worker runs (only creation and refusal are observed).
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let planner: string;
let objective: string;
const req: Record<string, ReturnType<typeof Requirement.parse>> = {};
const EARLIER = 505;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const pickPath = (project: string, q: Record<string, string>) =>
  `/v1/projects/${project}/requirement-search?${new URLSearchParams(q)}`;
const pick = (project: string, q: Record<string, string>, c = alice, hh = h) =>
  migrated.get(c)!.get(pickPath(project, q), hh);
const page = async (project: string, q: Record<string, string>, c = alice) => {
  const [result, original] = await Promise.all([
    pick(project, q, c).expect(200),
    c.get(pickPath(project, q), h).expect(200),
  ]);
  expect(result.body).toEqual(original.body);
  expect(result.headers.etag).toBe(original.headers.etag);
  return ProjectRequirementSearchPage.parse(result.body);
};
const search = (q: Record<string, string>, c = alice) =>
  c.get(`/v1/tenants/${tenant}/search?${new URLSearchParams(q).toString()}`);
async function requirement(project: string, statement: string, agreed = true) {
  const r = Requirement.parse(
    (await alice.post(`/v1/projects/${project}/requirements`, { statement }, h).expect(201)).body,
  );
  if (!agreed) return r;
  return Requirement.parse(
    (
      await alice
        .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
        .expect(200)
    ).body,
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `plan-picker-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'plan-picker');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'plan-picker-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  const me = (await alice.get('/v1/me').expect(200)).body.id as string;

  // Commerce: 505 earlier records (agreed, drafts and superseded ones, arranged in bulk), then
  // the requirement to plan against. Analytics has its own REQ-1.
  await db.su.query(
    `INSERT INTO requirements (tenant_id, company_id, project_id, seq, key, statement, status, created_by)
     SELECT $1, $2, $3, 0, '', 'Earlier rule ' || g || ' about checkout',
            CASE WHEN g % 5 = 0 THEN 'draft' WHEN g % 7 = 0 THEN 'superseded' ELSE 'agreed' END, $4
       FROM generate_series(1, ${EARLIER}) g ORDER BY g`,
    [tenant, p.company, p.commerceProject, me],
  );
  req.late = await requirement(p.commerceProject, 'Refunds reach the card within five days');
  req.analytics = await requirement(p.analyticsProject, 'Dashboards load in two seconds');
  req.draft = await requirement(p.analyticsProject, 'Dashboards export as CSV', false);
  expect([req.late.key, req.analytics.key]).toEqual([`REQ-${EARLIER + 1}`, 'REQ-1']);

  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: ['ollama:qwen3:4b'],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: Math.max(cur.maxCostMicros, 10_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  planner = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'planner',
          name: 'Planner',
          roleTitle: 'Engineer',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: ['ollama:qwen3:4b'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  objective = Objective.parse(
    (await alice.post(`/v1/companies/${p.company}/objectives`, { title: 'Refunds' }, h).expect(201))
      .body,
  ).id;
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: objective }, ifm(commerce.version))
    .expect(200);
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('the project requirement picker (ADR-0108)', () => {
  it('finds the agreed requirement after 500 earlier records, by key, number or statement', async () => {
    const byKey = await page(p.commerceProject, { q: req.late.key, status: 'agreed' });
    expect(byKey.items).toEqual([
      expect.objectContaining({
        id: req.late.id,
        key: req.late.key,
        match: 'key',
        status: 'agreed',
      }),
    ]);
    const byNumber = await page(p.commerceProject, { q: String(EARLIER + 1), status: 'agreed' });
    expect(byNumber.items[0]).toMatchObject({ id: req.late.id, match: 'key' });
    const byText = await page(p.commerceProject, { q: 'refunds reach', status: 'agreed' });
    expect(byText.items).toEqual([expect.objectContaining({ id: req.late.id, match: 'prefix' })]);
    // Listed without a query, newest key first: it is on the first page.
    const first = await page(p.commerceProject, { status: 'agreed' });
    expect(first.items[0]).toMatchObject({ id: req.late.id, match: 'listed' });
    expect(
      first.items.every((x) => x.status === 'agreed' && x.projectId === p.commerceProject),
    ).toBe(true);
  });

  it('pages every agreed requirement exactly once, filtering before paging', async () => {
    const expected = Number(
      (
        await db.su.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM requirements WHERE project_id = $1 AND status = 'agreed'`,
          [p.commerceProject],
        )
      ).rows[0]!.n,
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: ReturnType<typeof ProjectRequirementSearchPage.parse> = await page(
        p.commerceProject,
        { status: 'agreed', limit: '50', ...(cursor ? { cursor } : {}) },
      );
      expect(r.items.length).toBeLessThanOrEqual(50);
      if (r.nextCursor) expect(r.items).toHaveLength(50);
      seen.push(...r.items.map((x) => x.id));
      cursor = r.nextCursor;
      pages += 1;
      expect(pages).toBeLessThan(20);
    } while (cursor);
    expect(seen).toHaveLength(expected);
    expect(new Set(seen).size).toBe(expected);
    expect(expected).toBeGreaterThan(300);
    // Statement matches page the same way, ranked prefix before contains.
    const text = await page(p.commerceProject, { q: 'checkout', status: 'agreed', limit: '50' });
    expect(text.items).toHaveLength(50);
    expect(text.items.every((x) => x.match === 'contains')).toBe(true);
    expect(text.nextCursor).toEqual(expect.any(String));
  });

  it('keeps a key shared by two projects to the project searched, here and in the tenant search', async () => {
    const commerce1 = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM requirements WHERE project_id = $1 AND key = 'REQ-1'`,
        [p.commerceProject],
      )
    ).rows[0]!.id;
    const inCommerce = await page(p.commerceProject, { q: 'REQ-1' });
    expect(inCommerce.items.map((x) => x.id)).toEqual([commerce1]);
    const inAnalytics = await page(p.analyticsProject, { q: 'REQ-1' });
    expect(inAnalytics.items.map((x) => x.id)).toEqual([req.analytics.id]);

    const all = SearchPage.parse(
      (await search({ q: 'REQ-1', kind: 'requirement' }).expect(200)).body,
    );
    expect(
      all.items
        .filter((x) => x.identifier === 'key')
        .map((x) => x.id)
        .sort(),
    ).toEqual([commerce1, req.analytics.id].sort());
    const scoped = SearchPage.parse(
      (await search({ q: 'REQ-1', kind: 'requirement', projectId: p.analyticsProject }).expect(200))
        .body,
    );
    expect(scoped.items.map((x) => x.id)).toEqual([req.analytics.id]);
    expect(scoped.items[0]!.context.projectId).toBe(p.analyticsProject);
    // Status applies too: Analytics has one draft and no superseded requirement.
    const drafts = SearchPage.parse(
      (
        await search({
          q: 'dashboards',
          kind: 'requirement',
          projectId: p.analyticsProject,
          status: 'draft',
        }).expect(200)
      ).body,
    );
    expect(drafts.items.map((x) => x.id)).toEqual([req.draft.id]);
    // Status needs kind=requirement; the project filter needs a project-scoped kind (ADR-0120).
    expect(
      (await search({ q: 'REQ-1', kind: 'company', projectId: p.analyticsProject }).expect(400))
        .body.code,
    ).toBe('validation_failed');
    expect(
      (await search({ q: 'REQ-1', kind: 'task', status: 'agreed' }).expect(400)).body.code,
    ).toBe('validation_failed');
  });

  it('refuses a cursor replayed across projects, status filters or queries', async () => {
    const one = await page(p.commerceProject, { status: 'agreed', limit: '5' });
    const cursor = one.nextCursor!;
    expect(cursor).toEqual(expect.any(String));
    const code = async (project: string, q: Record<string, string>) =>
      (await pick(project, { ...q, cursor }).expect(400)).body.code;
    expect(await code(p.analyticsProject, { status: 'agreed', limit: '5' })).toBe('invalid_cursor');
    expect(await code(p.commerceProject, { status: 'draft', limit: '5' })).toBe('invalid_cursor');
    expect(await code(p.commerceProject, { limit: '5' })).toBe('invalid_cursor');
    expect(await code(p.commerceProject, { status: 'agreed', q: 'refunds', limit: '5' })).toBe(
      'invalid_cursor',
    );
    const [payload, tag] = cursor.split('.');
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString()), seq: 1 }),
    ).toString('base64url');
    await pick(p.commerceProject, {
      status: 'agreed',
      limit: '5',
      cursor: `${forged}.${tag}`,
    }).expect(400);
    // The same cursor continues its own scope, without repeating the first page.
    const two = await page(p.commerceProject, { status: 'agreed', limit: '5', cursor });
    expect(two.items.map((x) => x.id)).not.toContain(one.items[0]!.id);

    // The tenant search binds project and status to its cursor too.
    const t1 = SearchPage.parse(
      (
        await search({
          q: 'checkout',
          kind: 'requirement',
          projectId: p.commerceProject,
          status: 'agreed',
          limit: '5',
        }).expect(200)
      ).body,
    );
    const tc = t1.nextCursor!;
    expect(tc).toEqual(expect.any(String));
    for (const q of [
      { q: 'checkout', kind: 'requirement', projectId: p.analyticsProject, status: 'agreed' },
      { q: 'checkout', kind: 'requirement', projectId: p.commerceProject, status: 'draft' },
      { q: 'checkout', kind: 'requirement', projectId: p.commerceProject },
      { q: 'checkout', kind: 'requirement' },
    ])
      expect((await search({ ...q, limit: '5', cursor: tc }).expect(400)).body.code).toBe(
        'invalid_cursor',
      );
    await search({
      q: 'checkout',
      kind: 'requirement',
      projectId: p.commerceProject,
      status: 'agreed',
      limit: '5',
      cursor: tc,
    }).expect(200);
  });

  it('is tenant-scoped: another tenant or a non-member gets 404; an auditor may read', async () => {
    await pick(p.commerceProject, { q: 'REQ-1' }, bob, bh).expect(404);
    await pick(p.commerceProject, { q: 'REQ-1' }, bob, h).expect(404);
    await pick(randomUUID(), { q: 'REQ-1' }).expect(404);
    expect((await page(p.analyticsProject, { q: 'REQ-1' }, carol)).items).toHaveLength(1);
    await pick(p.commerceProject, { q: 'x'.repeat(201) }).expect(400);
    await pick(p.commerceProject, { limit: '51' }).expect(400);
    await pick(p.commerceProject, { status: 'done' }).expect(400);
  });

  it('plans against the found requirement; one superseded after selection is refused', async () => {
    const pickable = await requirement(p.commerceProject, 'Partial refunds keep the order open');
    const found = await page(p.commerceProject, { q: pickable.key, status: 'agreed' });
    expect(found.items.map((x) => x.id)).toEqual([pickable.id]);

    const create = (requirementIds: string[]) =>
      alice.post(
        `/v1/objectives/${objective}/plan-drafts`,
        { projectId: p.commerceProject, agentId: planner, requirementIds },
        { ...h, 'Idempotency-Key': randomUUID() },
      );
    const drafted = PlanDraft.parse((await create([req.late.id]).expect(201)).body);
    expect(drafted.requirements.map((r) => r.key)).toEqual([req.late.key]);

    // Superseded after it was chosen in the picker: creation refuses it and records nothing.
    await db.su.query(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [pickable.id]);
    const before = (
      await db.su.query(`SELECT count(*)::int AS n FROM plan_drafts WHERE tenant_id = $1`, [tenant])
    ).rows[0];
    const refused = await create([pickable.id]).expect(409);
    expect(refused.body.code).toBe('plan_requirement_unavailable');
    expect(
      (
        await db.su.query(`SELECT count(*)::int AS n FROM plan_drafts WHERE tenant_id = $1`, [
          tenant,
        ])
      ).rows[0],
    ).toEqual(before);
    // The picker no longer offers it among agreed requirements; by its key it shows superseded.
    expect((await page(p.commerceProject, { q: pickable.key, status: 'agreed' })).items).toEqual(
      [],
    );
    expect((await page(p.commerceProject, { q: pickable.key })).items[0]).toMatchObject({
      status: 'superseded',
    });
  });
});
