import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraftPreview,
  Project,
  ProjectSpendLimit,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0217 security negatives for the Cowork composer's preview and create. Real Keycloak tokens
 * against the Rust API and real PostgreSQL with RLS; nothing is mocked. Every refusal here drafts
 * nothing: the tests check plan_drafts and plan_dispatches stay empty for the prompts used.
 */
const ROUTE = 'ollama:qwen3:4b';
const PAID = 'openai-compatible:paid:m';
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner of alpha
let carol: ApiClient; // auditor of alpha
let dave: ApiClient; // member of alpha
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let tenant: string;
let objective: string;
let planner: string;
let paidPlanner: string;
let poolPlanner: string;
let foreignPlanner: string;
let bobObjective: string;
let foreignRequirement: string;
const ids: Record<string, string> = {};
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });

const previewOf = (
  who: ApiClient,
  agentId = planner,
  projectId = p.commerceProject,
  target = objective,
  headers = h,
) =>
  who.get(
    `/v1/objectives/${target}/plan-draft-preview?projectId=${projectId}&agentId=${agentId}`,
    headers,
  );
const basisOf = async (who: ApiClient = alice, agentId = planner) =>
  PlanDraftPreview.parse((await previewOf(who, agentId).expect(200)).body).basis!;
const compose = (who: ApiClient, body: Record<string, unknown>, target = objective, headers = h) =>
  who.post(
    `/v1/objectives/${target}/plan-drafts`,
    { projectId: p.commerceProject, agentId: planner, ...body },
    headers,
  );
const nothingDrafted = async (prompt: string) => {
  const r = await db.su.query(
    `SELECT d.id FROM plan_drafts d LEFT JOIN plan_dispatches x ON x.draft_id = d.id
      WHERE d.cowork_intent = $1`,
    [prompt],
  );
  expect(r.rowCount).toBe(0);
};
const membership = (userId: string, set: string) =>
  db.su.query(`UPDATE memberships SET ${set} WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { env: { WORKER_POOLS_ENABLED: 'true' } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-sec');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  await alice
    .post(
      `/v1/companies/${p.company}/model-endpoints`,
      {
        alias: 'paid',
        baseUrl: 'http://127.0.0.1:9/v1',
        pricePer1kPromptMicros: 1000,
        pricePer1kCompletionMicros: 1000,
      },
      h,
    )
    .expect(201);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [ROUTE, PAID],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: cur.maxDurationSeconds,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Silent' }, h).expect(201))
      .body,
  );
  const agent = async (company: string, slug: string, route: string, workerPoolId?: string) =>
    (
      await alice
        .post(
          `/v1/companies/${company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Planner',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
            ...(workerPoolId ? { workerPoolId } : {}),
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent(p.company, 'sec-planner', ROUTE);
  paidPlanner = await agent(p.company, 'sec-paid', PAID);
  poolPlanner = await agent(p.company, 'sec-pool', ROUTE, pool.id);
  const company2 = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'second', name: 'Second' }, h)
      .expect(201)
  ).body.id as string;
  foreignPlanner = await agent(company2, 'other-co-planner', ROUTE);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  ).id;
  const proj = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: objective }, ifm(proj.version))
    .expect(200);
  // An agreed requirement of another project of the same company.
  foreignRequirement = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/requirements`,
        { statement: 'Dashboards load in under a second.' },
        h,
      )
      .expect(201)
  ).body.id as string;

  const bobTenant = await createTenant(bob, 'cowork-sec-other');
  bh = { 'X-Tenant-Id': bobTenant };
  const bp = await seedPortfolio(bob, bobTenant);
  bobObjective = Objective.parse(
    (await bob.post(`/v1/companies/${bp.company}/objectives`, { title: 'Theirs' }, bh).expect(201))
      .body,
  ).id;
}, 240_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('Cowork composer: who and what can be drafted (ADR-0217)', () => {
  it('another tenant can neither preview nor draft for this objective', async () => {
    const prompt = `cross-tenant ${randomUUID()}`;
    const basis = await basisOf();
    await previewOf(bob, planner, p.commerceProject, objective, bh).expect(404);
    // A non-member naming this tenant is refused without learning whether the objective exists.
    await previewOf(bob, planner, p.commerceProject, objective, h).expect(404);
    expect(
      [403, 404].includes(
        (await compose(bob, { intent: { prompt }, basis }, objective, bh)).status,
      ),
    ).toBe(true);
    await compose(bob, { intent: { prompt }, basis }, objective, h).expect(404);
    // Nor can alice reach bob's objective from her tenant.
    await previewOf(alice, planner, p.commerceProject, bobObjective).expect(404);
    await nothingDrafted(prompt);
  });

  it('refuses a planner, project or requirement from outside the selection', async () => {
    const prompt = `mismatch ${randomUUID()}`;
    const basis = await basisOf();
    // A planner of another company of the same tenant.
    await previewOf(alice, foreignPlanner).expect(404);
    await compose(alice, { intent: { prompt }, basis, agentId: foreignPlanner }).expect(404);
    // A project of this company not linked to the objective.
    await previewOf(alice, planner, p.analyticsProject).expect(404);
    await compose(alice, { intent: { prompt }, basis, projectId: p.analyticsProject }).expect(404);
    // A requirement of another project, and one that does not exist.
    for (const rid of [foreignRequirement, randomUUID()])
      await compose(alice, { intent: { prompt }, basis, requirementIds: [rid] }).expect(404);
    await nothingDrafted(prompt);
  });

  it('an auditor reads but neither previews nor drafts', async () => {
    const prompt = `auditor ${randomUUID()}`;
    const basis = await basisOf();
    await previewOf(carol).expect(403);
    expect((await compose(carol, { intent: { prompt }, basis }).expect(403)).body.code).toBe(
      'forbidden',
    );
    await carol.get(`/v1/objectives/${objective}/plan-drafts`, h).expect(200);
    await nothingDrafted(prompt);
  });

  it('a suspended member, or one whose permission was removed after review, cannot draft', async () => {
    const prompt = `revoked ${randomUUID()}`;
    const basis = await basisOf(dave);
    await membership(ids.dave!, `state = 'suspended'`);
    try {
      expect([403, 404]).toContain((await previewOf(dave)).status);
      expect([403, 404]).toContain((await compose(dave, { intent: { prompt }, basis })).status);
    } finally {
      await membership(ids.dave!, `state = 'active'`);
    }
    await membership(ids.dave!, `role = 'auditor'`);
    try {
      await compose(dave, { intent: { prompt }, basis }).expect(403);
    } finally {
      await membership(ids.dave!, `role = 'member'`);
    }
    await nothingDrafted(prompt);
  });

  it('a spent project budget after review is the domain conflict, before any draft', async () => {
    const prompt = `spent ${randomUUID()}`;
    const basis = await basisOf(alice, paidPlanner);
    const cur = ProjectSpendLimit.parse(
      (await alice.get(`/v1/projects/${p.commerceProject}/spend-limit`, h).expect(200)).body,
    );
    await alice
      .put(`/v1/projects/${p.commerceProject}/spend-limit`, { limitMicros: 0 }, ifm(cur.version))
      .expect(200);
    const v = PlanDraftPreview.parse((await previewOf(alice, paidPlanner).expect(200)).body);
    expect(v.eligible).toBe(false);
    expect(v.basis).toBeNull();
    expect(v.projectSpend).toMatchObject({ limitMicros: 0, remainingMicros: 0 });
    const r = await compose(alice, { intent: { prompt }, basis, agentId: paidPlanner }).expect(409);
    expect(r.body.code).toBe('project_spend_limit_exceeded');
    await nothingDrafted(prompt);
  });

  it('an offline pool planner is refused, and no basis is issued for it', async () => {
    const prompt = `offline ${randomUUID()}`;
    const v = PlanDraftPreview.parse((await previewOf(alice, poolPlanner).expect(200)).body);
    expect(v.eligible).toBe(false);
    expect(v.blocking?.code).toBe('pool_offline');
    expect(v.basis).toBeNull();
    // Even with another selection's basis, the domain refusal comes first.
    const basis = await basisOf();
    const r = await compose(alice, { intent: { prompt }, basis, agentId: poolPlanner }).expect(503);
    expect(r.body.code).toBe('pool_offline');
    await nothingDrafted(prompt);
  });

  it('a stale or replayed basis across scopes is a precondition failure', async () => {
    const prompt = `scope ${randomUUID()}`;
    const basis = await basisOf(dave);
    // dave's basis, sent by alice for the same selection.
    expect((await compose(alice, { intent: { prompt }, basis }).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    // A missing basis is 428 for every role that may draft.
    expect((await compose(dave, { intent: { prompt } }).expect(428)).body.code).toBe(
      'precondition_required',
    );
    await nothingDrafted(prompt);
  });
});
