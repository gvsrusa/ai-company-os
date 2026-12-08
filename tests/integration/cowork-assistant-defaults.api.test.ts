import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  AssistantDuplicateReceipt,
  AssistantSettings,
  AssistantSettingsList,
  BlueprintPlan,
  BlueprintVersionSummary,
  ExecutionPolicy,
  InvitationCreated,
  ResolvedPickerDefaults,
  RoleHirePreview,
  RoleHireReceipt,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 05b — manage an installed assistant and its picker defaults (ADR-0222). Real Keycloak
 * principals and PostgreSQL under app_runtime. Employees come from a selective role hire, a full
 * blueprint apply and the ordinary create path; duplicates, settings, order and personal picker
 * defaults are exercised through the native API.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // member
let tenant: string;
let h: Record<string, string>;
let p: Portfolio;
const ids: Record<string, string> = {};

const settingsPath = (agent: string) => `/v1/agents/${agent}/assistant-settings`;
const listOf = async (company = p.company, who = alice) =>
  AssistantSettingsList.parse(
    (await who.get(`/v1/companies/${company}/assistant-settings`, h).expect(200)).body,
  );
const settingsOf = async (agent: string) =>
  AssistantSettings.parse((await alice.get(settingsPath(agent), h).expect(200)).body);
const agentOf = async (agent: string) =>
  Agent.parse((await alice.get(`/v1/agents/${agent}`, h).expect(200)).body);
const duplicate = (agent: string, body: object, key = randomUUID(), who = alice) =>
  who.post(`/v1/agents/${agent}/duplicates`, body, { ...h, 'Idempotency-Key': key });
const reviewed = async (agent: string) => {
  const s = await settingsOf(agent);
  return { sourceRevision: s.agentVersion, sourceSettingsRevision: s.revision };
};
const defaultsOf = async (agent: string, project?: string, who = alice, company = p.company) =>
  ResolvedPickerDefaults.parse(
    (
      await who
        .get(
          `/v1/companies/${company}/assistant-defaults?agentId=${agent}${project ? `&projectId=${project}` : ''}`,
          h,
        )
        .expect(200)
    ).body,
  );
const saveDefaults = (body: object, who = alice, company = p.company) =>
  who.put(`/v1/companies/${company}/assistant-defaults`, body, h);
const company = async (slug: string) =>
  (await alice.post(`/v1/tenants/${tenant}/companies`, { slug, name: slug }).expect(201)).body
    .id as string;
const createAgent = async (companyId: string, slug: string, route = 'ollama:qwen3:4b') =>
  Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${companyId}/agents`,
          {
            slug,
            name: slug[0]!.toUpperCase() + slug.slice(1),
            roleTitle: 'Analyst',
            instructions: `You are ${slug}. Read the task and its criteria first.`,
            allowedTools: ['task_details'],
            modelRoute: route,
          },
          h,
        )
        .expect(201)
    ).body,
  );
/** Rows in every table that references an employee, other than its own settings and lineage. */
async function authorityRows(agent: string) {
  const tables = (
    await db.su.query<{ table_name: string; column_name: string }>(
      `SELECT c.table_name, c.column_name FROM information_schema.columns c
         JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
          AND c.column_name IN ('agent_id', 'reviewer_agent_id', 'assignee_agent_id', 'grantee_agent_id')
          AND c.table_name NOT IN ('assistant_settings', 'assistant_lineage')`,
    )
  ).rows;
  const found: Record<string, number> = {};
  for (const { table_name, column_name } of tables) {
    const n = (
      await db.su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table_name} WHERE ${column_name} = $1`,
        [agent],
      )
    ).rows[0]!.n;
    if (n > 0) found[`${table_name}.${column_name}`] = n;
  }
  return found;
}
const agentsIn = async (companyId: string) =>
  (
    await db.su.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM agents WHERE company_id = $1`,
      [companyId],
    )
  ).rows[0]!.n;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'assistant-defaults');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);

  // A template with one role, hired selectively into the portfolio company and applied in full
  // to another company.
  const src = await company('ad-source');
  await createAgent(src, 'lead');
  const b = (await alice.post(`/v1/companies/${src}/blueprints`, { name: 'Leads' }, h).expect(201))
    .body.id as string;
  ids.version = BlueprintVersionSummary.parse(
    (await alice.post(`/v1/companies/${src}/blueprints/${b}/versions`, {}, h).expect(201)).body,
  ).id;
  const preview = RoleHirePreview.parse(
    (
      await alice
        .get(
          `/v1/companies/${p.company}/role-hire-preview?versionId=${ids.version}&roleKey=agent:lead`,
          h,
        )
        .expect(200)
    ).body,
  );
  ids.hired = RoleHireReceipt.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/role-hires`,
          {
            versionId: preview.versionId,
            roleKey: preview.role.key,
            confirmOmitted: preview.dependencies
              .filter((d) => d.state === 'omitted')
              .map((d) => d.kind),
            basis: preview.basis,
          },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  ).agentId;
  ids.applied = await company('ad-applied');
  const plan = BlueprintPlan.parse(
    (
      await alice
        .post(
          `/v1/companies/${ids.applied}/apply-blueprint`,
          { versionId: ids.version, dryRun: true },
          h,
        )
        .expect(200)
    ).body,
  );
  await alice
    .post(
      `/v1/companies/${ids.applied}/apply-blueprint`,
      { versionId: ids.version, planDigest: plan.planDigest },
      h,
    )
    .expect(201);
  ids.appliedAgent = (await listOf(ids.applied)).items[0]!.agentId;
  ids.ada = (await createAgent(p.company, 'ada')).id;
  ids.rex = (await createAgent(p.company, 'rex', 'test:scripted')).id;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('installed assistant settings', () => {
  it('lists employees in a deterministic order with safe defaults', async () => {
    const list = await listOf();
    expect(list.orderRevision).toBe(0);
    expect(list.items.map((i) => i.agentId)).toEqual([ids.hired, ids.ada, ids.rex]);
    expect(list.items.map((i) => i.position)).toEqual([0, 1, 2]);
    for (const i of list.items) {
      expect(i).toMatchObject({ revision: 0, avatar: 'initials', emoji: null, suggestions: [] });
      expect(i.lineage).toBeNull();
    }
    expect(list.items[0]!.template).toEqual({ versionId: ids.version, roleKey: 'agent:lead' });
  });

  it('saves presentation and suggestions under the settings revision; they survive reload', async () => {
    const r = await alice
      .patch(
        settingsPath(ids.ada!),
        { avatar: 'spark', emoji: '🦊', suggestions: ['Summarize this week’s orders'] },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(200);
    expect(r.headers.etag).toBe('"1"');
    const s = await settingsOf(ids.ada!);
    expect(s).toMatchObject({
      revision: 1,
      avatar: 'spark',
      emoji: '🦊',
      suggestions: ['Summarize this week’s orders'],
    });
    // A stale tab saves nothing.
    const stale = await alice
      .patch(settingsPath(ids.ada!), { emoji: null }, { ...h, 'If-Match': '"0"' })
      .expect(412);
    expect(stale.body.code).toBe('precondition_failed');
    await alice.patch(settingsPath(ids.ada!), { emoji: null }, h).expect(428);
    expect((await settingsOf(ids.ada!)).emoji).toBe('🦊');
  });

  it('pauses an employee out of new selections and re-enables only with an allowed route', async () => {
    await alice
      .patch(settingsPath(ids.rex!), { enabled: false }, { ...h, 'If-Match': '"0"' })
      .expect(200);
    expect((await agentOf(ids.rex!)).status).toBe('paused');
    const d = await defaultsOf(ids.rex!);
    expect(d.resolved.eligible).toBe(false);
    expect(d.resolved.reason).toContain('paused');
    // rex's only route is not allowed by the default policy.
    const refused = await alice
      .patch(settingsPath(ids.rex!), { enabled: true }, { ...h, 'If-Match': '"1"' })
      .expect(409);
    expect(refused.body.detail).toContain('test:scripted');
    expect((await agentOf(ids.rex!)).status).toBe('paused');
  });

  it('refuses to plan with an employee paused between picking and submitting', async () => {
    const objective = (
      await alice.post(`/v1/companies/${p.company}/objectives`, { title: 'Ship history' }, h)
    ).body.id as string;
    const proj = (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body;
    await alice
      .patch(
        `/v1/projects/${p.commerceProject}`,
        { objectiveId: objective },
        { ...h, 'If-Match': `"${proj.version}"` },
      )
      .expect(200);
    const path = `/v1/objectives/${objective}/plan-draft-preview?projectId=${p.commerceProject}&agentId=${ids.ada}`;
    expect((await alice.get(path, h).expect(200)).body.blocking?.message ?? '').not.toContain(
      'paused',
    );
    const s = await settingsOf(ids.ada!);
    await alice
      .patch(settingsPath(ids.ada!), { enabled: false }, { ...h, 'If-Match': `"${s.revision}"` })
      .expect(200);
    // The planner check the composer runs at submission now refuses it, with the reason.
    const refused = (await alice.get(path, h).expect(200)).body;
    expect(refused.eligible).toBe(false);
    expect(refused.blocking.message).toContain('paused');
    await alice
      .patch(settingsPath(ids.ada!), { enabled: true }, { ...h, 'If-Match': `"${s.revision + 1}"` })
      .expect(200);
    expect((await agentOf(ids.ada!)).status).toBe('active');
  });

  it('reorders against the order revision and refuses a stale tab', async () => {
    const before = await listOf();
    const reversed = before.items.map((i) => i.agentId).reverse();
    const saved = AssistantSettingsList.parse(
      (
        await alice
          .put(
            `/v1/companies/${p.company}/assistant-order`,
            { revision: before.orderRevision, agentIds: reversed },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(saved.orderRevision).toBe(before.orderRevision + 1);
    expect(saved.items.map((i) => i.agentId)).toEqual(reversed);
    // The other tab still holds the old revision.
    await alice
      .put(
        `/v1/companies/${p.company}/assistant-order`,
        { revision: before.orderRevision, agentIds: before.items.map((i) => i.agentId) },
        h,
      )
      .expect(412);
    // A list that misses an employee moves nothing.
    await alice
      .put(
        `/v1/companies/${p.company}/assistant-order`,
        { revision: saved.orderRevision, agentIds: reversed.slice(1) },
        h,
      )
      .expect(412);
    const reload = await listOf();
    expect(reload.items.map((i) => i.agentId)).toEqual(reversed);
    expect(reload.items.map((i) => i.position)).toEqual([0, 1, 2]);
  });
});

describe('duplicating an installed assistant', () => {
  it('copies a selective hire into one independently editable, paused employee with lineage', async () => {
    const source = await settingsOf(ids.hired!);
    const sourceAgent = await agentOf(ids.hired!);
    const orderBefore = (await listOf()).orderRevision;
    const key = randomUUID();
    const body = { ...(await reviewed(ids.hired!)), slug: 'lead-copy', name: 'Lead (copy)' };
    const r = AssistantDuplicateReceipt.parse(
      (await duplicate(ids.hired!, body, key).expect(201)).body,
    );
    ids.copy = r.agent.id;
    expect(r.agent).toMatchObject({
      slug: 'lead-copy',
      name: 'Lead (copy)',
      roleTitle: sourceAgent.roleTitle,
      instructions: sourceAgent.instructions,
      instructionsDigest: sourceAgent.instructionsDigest,
      modelRoutes: sourceAgent.modelRoutes,
      allowedTools: [],
      workerPoolId: null,
      departmentId: null,
      reportsToAgentId: null,
      designRole: 'none',
      status: 'paused',
    });
    expect(r.settings.lineage).toMatchObject({
      sourceAgentId: ids.hired,
      sourceAgentVersion: source.agentVersion,
      sourceSettingsRevision: source.revision,
      sourceInstructionsDigest: sourceAgent.instructionsDigest,
      sourceTemplate: { versionId: ids.version, roleKey: 'agent:lead' },
    });
    expect(r.settings.template).toBeNull();
    expect(r.orderRevision).toBe(orderBefore + 1);
    const row = (
      await db.su.query(
        `SELECT blueprint_version_id, blueprint_key, allowed_tools, service_owner_id FROM agents WHERE id = $1`,
        [ids.copy],
      )
    ).rows[0];
    expect(row).toEqual({
      blueprint_version_id: null,
      blueprint_key: null,
      allowed_tools: [],
      service_owner_id: null,
    });
    // No credential, MCP grant, folder grant, approval, budget or any other authority row.
    expect(await authorityRows(ids.copy!)).toEqual({});

    // Retry after a lost acknowledgement: the same receipt, one employee.
    const count = await agentsIn(p.company);
    const again = await duplicate(ids.hired!, body, key).expect(201);
    expect(again.body.agent.id).toBe(ids.copy);
    expect(await agentsIn(p.company)).toBe(count);
    await duplicate(ids.hired!, { ...body, name: 'Other' }, key).expect(422);
  });

  it('edits the copy without touching its source', async () => {
    const copy = await settingsOf(ids.copy!);
    await alice
      .patch(
        settingsPath(ids.copy!),
        { suggestions: ['Only on the copy'], enabled: true },
        { ...h, 'If-Match': `"${copy.revision}"` },
      )
      .expect(200);
    const a = await agentOf(ids.copy!);
    await alice
      .patch(`/v1/agents/${ids.copy}`, { name: 'Lead two' }, { ...h, 'If-Match': `"${a.version}"` })
      .expect(200);
    expect((await agentOf(ids.copy!)).status).toBe('active');
    expect((await agentOf(ids.hired!)).name).toBe('Lead');
    expect((await settingsOf(ids.hired!)).suggestions).toEqual([]);
    expect((await settingsOf(ids.copy!)).lineage?.sourceName).toBe('Lead');
  });

  it('copies a full-apply employee, and refuses a taken slug or a changed source', async () => {
    const full = await duplicate(ids.appliedAgent!, {
      ...(await reviewed(ids.appliedAgent!)),
      slug: 'lead-two',
      name: 'Lead two',
    }).expect(201);
    expect(full.body.settings.lineage.sourceTemplate.roleKey).toBe('agent:lead');
    expect(full.body.agent.companyId).toBe(ids.applied);

    const count = await agentsIn(p.company);
    const taken = await duplicate(ids.ada!, {
      ...(await reviewed(ids.ada!)),
      slug: 'rex',
      name: 'Rex 2',
    }).expect(409);
    expect(taken.body.errors?.[0]?.path).toBe('slug');
    const old = await reviewed(ids.ada!);
    await alice
      .patch(
        settingsPath(ids.ada!),
        { avatar: 'eye' },
        { ...h, 'If-Match': `"${old.sourceSettingsRevision}"` },
      )
      .expect(200);
    const stale = await duplicate(ids.ada!, { ...old, slug: 'ada-copy', name: 'Ada 2' }).expect(
      412,
    );
    expect(stale.body.detail).toContain('changed since you reviewed');
    await duplicate(ids.ada!, {
      ...old,
      sourceRevision: old.sourceRevision + 5,
      slug: 'ada-copy',
      name: 'Ada 2',
    }).expect(412);
    // No Idempotency-Key: refused before anything is read.
    await alice
      .post(
        `/v1/agents/${ids.ada}/duplicates`,
        { ...(await reviewed(ids.ada!)), slug: 'ada-copy', name: 'Ada 2' },
        h,
      )
      .expect(400);
    expect(await agentsIn(p.company)).toBe(count);
  });

  it('makes a reorder from a tab opened before a duplicate stale', async () => {
    const before = await listOf();
    await duplicate(ids.ada!, {
      ...(await reviewed(ids.ada!)),
      slug: 'ada-copy',
      name: 'Ada 2',
    }).expect(201);
    await alice
      .put(
        `/v1/companies/${p.company}/assistant-order`,
        { revision: before.orderRevision, agentIds: before.items.map((i) => i.agentId) },
        h,
      )
      .expect(412);
    const after = await listOf();
    expect(after.items.at(-1)!.slug).toBe('ada-copy');
  });
});

describe('personal picker defaults', () => {
  it('starts from safe defaults resolved against current facts', async () => {
    const d = await defaultsOf(ids.ada!);
    expect(d).toMatchObject({
      revision: 0,
      projectId: null,
      model: { mode: 'lastUsed' },
      permission: { mode: 'fixed', value: 'ask' },
      reasoning: { mode: 'lastUsed' },
      lastUsed: { model: null, permission: null, reasoning: null, at: null },
    });
    expect(d.resolved.model).toEqual({
      state: 'ready',
      value: 'ollama:qwen3:4b',
      source: 'employee',
    });
    // Reasoning and permission capabilities are unknown until routes are qualified.
    expect(d.resolved.permission).toMatchObject({
      state: 'unavailable',
      reason: 'capabilityUnknown',
    });
    expect(d.resolved.reasoning).toMatchObject({
      state: 'unavailable',
      reason: 'capabilityUnknown',
    });
  });

  it('saves per person and destination under a revision', async () => {
    const body = {
      agentId: ids.ada,
      projectId: p.commerceProject,
      revision: 0,
      model: { mode: 'fixed', value: 'ollama:qwen3:4b' },
      permission: { mode: 'fixed', value: 'autoReadOnly' },
      reasoning: { mode: 'fixed', value: 'high' },
    };
    const saved = ResolvedPickerDefaults.parse((await saveDefaults(body).expect(200)).body);
    expect(saved.revision).toBe(1);
    expect(saved.resolved.model).toMatchObject({ state: 'ready', source: 'fixed' });
    await saveDefaults(body).expect(412);
    // Another destination and another person start from their own defaults.
    expect((await defaultsOf(ids.ada!, p.analyticsProject)).revision).toBe(0);
    expect((await defaultsOf(ids.ada!)).revision).toBe(0);
    expect((await defaultsOf(ids.ada!, p.commerceProject, carol)).revision).toBe(0);
    const reload = await defaultsOf(ids.ada!, p.commerceProject);
    expect(reload).toMatchObject({ revision: 1, reasoning: { mode: 'fixed', value: 'high' } });
    // A fixed model must be one of the employee's routes.
    await saveDefaults({
      ...body,
      revision: 1,
      model: { mode: 'fixed', value: 'openai:gpt-4.1' },
    }).expect(400);
  });

  it('gives a reviewable reason when a remembered route leaves current authority', async () => {
    const policy = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
    );
    const a = await agentOf(ids.ada!);
    await alice
      .patch(
        `/v1/agents/${ids.ada}`,
        { modelRoutes: ['ollama:qwen3:4b', 'test:scripted'] },
        { ...h, 'If-Match': `"${a.version}"` },
      )
      .expect(200);
    await alice
      .put(
        `/v1/companies/${p.company}/execution-policy`,
        {
          allowedTools: policy.allowedTools,
          allowedModelRoutes: ['test:scripted'],
          maxSteps: policy.maxSteps,
          maxToolCalls: policy.maxToolCalls,
          maxTotalTokens: policy.maxTotalTokens,
          maxDurationSeconds: policy.maxDurationSeconds,
          maxCostMicros: policy.maxCostMicros,
          routing: policy.routing,
          sandboxNetwork: policy.sandboxNetwork,
        },
        { ...h, 'If-Match': `"${policy.version}"` },
      )
      .expect(200);
    const notAllowed = await defaultsOf(ids.ada!, p.commerceProject);
    expect(notAllowed.resolved.model).toMatchObject({
      state: 'needsReview',
      reason: 'routeNotAllowed',
    });
    // Remove the remembered route from the employee.
    const b = await agentOf(ids.ada!);
    await alice
      .patch(
        `/v1/agents/${ids.ada}`,
        { modelRoutes: ['test:scripted'] },
        { ...h, 'If-Match': `"${b.version}"` },
      )
      .expect(200);
    const removed = await defaultsOf(ids.ada!, p.commerceProject);
    expect(removed.resolved.model).toMatchObject({ state: 'needsReview', reason: 'routeRemoved' });
    // The person's last-used default resolves to the employee's allowed route.
    expect((await defaultsOf(ids.ada!)).resolved.model).toEqual({
      state: 'ready',
      value: 'test:scripted',
      source: 'employee',
    });
  });

  it('records last-used values only when an authorized start commits (ADR-0222 §6)', async () => {
    const t = (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title: 'Remember me', description: 'Do it.', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body;
    await alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    const before = await defaultsOf(ids.ada!, p.analyticsProject);
    expect(before.lastUsed).toEqual({ model: null, permission: null, reasoning: null, at: null });
    const key = { ...h, 'Idempotency-Key': `start-${randomUUID()}` };
    const start = () => alice.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.ada }, key);
    const res = await start();
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    const after = await defaultsOf(ids.ada!, p.analyticsProject);
    // Only the model a run start applies; permission and reasoning are not applied by it.
    expect(after.lastUsed).toMatchObject({
      model: 'test:scripted',
      permission: null,
      reasoning: null,
    });
    expect(after.lastUsed.at).not.toBeNull();
    // The person's own choices are unchanged, and the last-used model now resolves.
    expect(after).toMatchObject({
      model: { mode: 'lastUsed' },
      permission: { mode: 'fixed', value: 'ask' },
      reasoning: { mode: 'lastUsed' },
    });
    expect(after.resolved.model).toMatchObject({ state: 'ready', value: 'test:scripted' });
    // A replay with the same key and a refused second start record nothing.
    await start().expect(202);
    await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: ids.ada }, h).expect(409);
    expect((await defaultsOf(ids.ada!, p.analyticsProject)).lastUsed).toEqual(after.lastUsed);
    // Another person and another destination are untouched.
    expect((await defaultsOf(ids.ada!, p.analyticsProject, carol)).lastUsed.at).toBeNull();
    expect((await defaultsOf(ids.ada!, p.commerceProject)).lastUsed.at).toBeNull();
    // The first use creates the person's row (revision 1, choices unchanged); later uses and
    // saves keep their own meaning: a save against it keeps the last-used values.
    expect(after.revision).toBe(1);
    const saved = ResolvedPickerDefaults.parse(
      (
        await saveDefaults({
          agentId: ids.ada,
          projectId: p.analyticsProject,
          revision: 1,
          model: { mode: 'lastUsed' },
          permission: { mode: 'fixed', value: 'autoReadOnly' },
          reasoning: { mode: 'lastUsed' },
        }).expect(200)
      ).body,
    );
    expect(saved).toMatchObject({ revision: 2, permission: { value: 'autoReadOnly' } });
    expect(saved.lastUsed).toEqual(after.lastUsed);
  });
});
