import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExecutionPolicy, Objective, PlanDraft, PlanDraftPreview, Project } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * ADR-0217 (Cowork slice 04): "Compose a governed plan". Real Keycloak users, real PostgreSQL with
 * RLS, real Temporal and the native (Rust) planning worker on the run-bound aicos_worker role. An
 * OpenAI-compatible fixture stands in for the model server and records exactly what the planning
 * call sent, so the test sees the founder's text arrive as the planner's user data.
 */
const marker = `COWORK-${randomBytes(6).toString('hex')}`;
const GOOD = 'openai-compatible:good:m';
const DOWN = 'openai-compatible:down:m';
const GOOD_PLAN = JSON.stringify({
  tasks: [{ key: 'summary', title: 'Summarize the orders', description: 'Weekly.' }],
});

let db: TestDatabase;
let api: RustTestApi;
let stopWorkers: (() => Promise<void>) | undefined;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let p: Portfolio;
let h: Record<string, string>;
let objective: string;
let otherObjective: string;
let planner: string;
let downPlanner: string;
const calls: { messages: { role: string; content: string }[] }[] = [];
const provider = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ messages: body.messages });
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: GOOD_PLAN }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }),
  );
});
const taskQueue = `test-cowork-plan-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const preview = async (agentId = planner, who = alice, projectId = p.commerceProject) =>
  PlanDraftPreview.parse(
    (
      await who
        .get(
          `/v1/objectives/${objective}/plan-draft-preview?projectId=${projectId}&agentId=${agentId}`,
          h,
        )
        .expect(200)
    ).body,
  );
const compose = (
  body: Record<string, unknown>,
  who: ApiClient = alice,
  key?: string,
  target = objective,
) =>
  who.post(
    `/v1/objectives/${target}/plan-drafts`,
    { projectId: p.commerceProject, agentId: planner, ...body },
    key ? { ...h, 'Idempotency-Key': key } : h,
  );
async function waitDraft(id: string) {
  const until = Date.now() + 60_000;
  for (;;) {
    const d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
    if (d.status !== 'draft' && d.status !== 'generating') return d;
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const draftsWith = async (text: string) =>
  (
    await db.su.query<{ id: string }>(`SELECT id FROM plan_drafts WHERE cowork_intent = $1`, [text])
  ).rows.map((r) => r.id);
const requestOf = (c: (typeof calls)[number]) => {
  try {
    return JSON.parse(c.messages.find((m) => m.role === 'user')?.content ?? '{}').request as
      string | undefined;
  } catch {
    return undefined;
  }
};
async function setPolicy(patch: Record<string, unknown>) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [GOOD, DOWN],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
        ...patch,
      },
      ifm(cur.version),
    )
    .expect(200);
}
async function link(projectId: string, objectiveId: string | null) {
  const cur = Project.parse((await alice.get(`/v1/projects/${projectId}`, h).expect(200)).body);
  await alice.patch(`/v1/projects/${projectId}`, { objectiveId }, ifm(cur.version)).expect(200);
}

beforeAll(async () => {
  db = await createTestDatabase();
  const planningTaskQueue = `${taskQueue}-rust`;
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const port = (provider.address() as AddressInfo).port;
  stopWorkers = await startNativeWorkflows(taskQueue, undefined, undefined, {
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    envelopeKey: TEST_ENVELOPE_KEY,
    planningTaskQueue,
    modelTransport: { ollamaUrl: 'http://127.0.0.1:1', allowLoopbackEndpoints: true },
  });
  api = await startRustApi(db, {
    taskQueue,
    env: { TEMPORAL_PLANNING_TASK_QUEUE: planningTaskQueue },
  });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  const tenant = await createTenant(alice, 'cowork-plan-tenant');
  const inv = (
    await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)
  ).body.code as string;
  await dave.post('/v1/invitations/redeem', { code: inv }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };

  // A port nothing listens on: the "down" planner's model cannot be reached.
  const probe = createNetServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const closed = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  for (const [alias, url] of [
    ['good', `http://127.0.0.1:${port}/good/v1`],
    ['down', `http://127.0.0.1:${closed}/v1`],
  ] as const)
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        { alias, baseUrl: url, pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 },
        h,
      )
      .expect(201);
  await setPolicy({});
  const agent = async (slug: string, route: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Planner',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('cowork-planner', GOOD);
  downPlanner = await agent('cowork-down', DOWN);
  const obj = async (title: string) =>
    Objective.parse(
      (await alice.post(`/v1/companies/${p.company}/objectives`, { title }, h).expect(201)).body,
    ).id;
  objective = await obj('Ship order history');
  otherObjective = await obj('Grow analytics');
  await link(p.commerceProject, objective);
}, 240_000);

afterAll(async () => {
  await stopWorkers?.();
  await api?.close();
  provider.close();
  await db?.drop();
});

describe('preview basis (ADR-0217)', () => {
  it('returns a signed basis with the policy, versions, ceilings and location', async () => {
    const v = await preview();
    expect(v.eligible).toBe(true);
    const policy = ExecutionPolicy.parse(
      (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
    );
    expect(v.basis).toMatchObject({
      objectiveVersion: v.objectiveVersion,
      projectVersion: v.projectVersion,
      agentVersion: v.agentVersion,
      policyVersion: policy.version,
      execution: 'platform',
      workerPoolId: null,
      routes: [GOOD],
      limits: { maxTotalTokens: policy.maxTotalTokens, maxDurationSeconds: 60 },
    });
    expect(v.basis?.token).toMatch(/\./);
    expect(v.limits).toEqual(v.basis!.limits);
    expect(v.projectSpend).toBeNull();
  });
});

describe('Draft plan from the composer', () => {
  it('pins the trimmed intent and the reviewed basis, and the text reaches the planning call', async () => {
    const prompt = `Summarize this week's orders for the team ${marker}`;
    const v = await preview();
    const before = calls.length;
    const r = await compose({ intent: { prompt: `  ${prompt} \n` }, basis: v.basis }).expect(201);
    const created = PlanDraft.parse(r.body);
    expect(created.coworkIntent).toEqual({ prompt });
    const pinned: Partial<NonNullable<typeof v.basis>> = { ...v.basis! };
    delete pinned.token;
    expect(created.previewBasis).toEqual(pinned);
    expect(created.agentId).toBe(planner);
    const done = await waitDraft(created.id);
    expect(done.status).toBe('ready');
    expect(done.coworkIntent).toEqual({ prompt });
    const sent = calls.slice(before).filter((c) => requestOf(c) === prompt);
    expect(sent).toHaveLength(1);
    // As user data only: never in the planner's instructions.
    expect(sent[0]!.messages.find((m) => m.role === 'system')!.content).not.toContain(marker);
    // The prompt stays out of the change record and the outbox.
    for (const sql of [
      `SELECT count(*)::int AS n FROM outbox_events WHERE payload::text LIKE $1`,
      `SELECT count(*)::int AS n FROM audit_events WHERE event_metadata::text LIKE $1`,
    ])
      expect((await db.su.query<{ n: number }>(sql, [`%${marker}%`])).rows[0]!.n).toBe(0);
    // The list projection carries it too.
    const list = (await alice.get(`/v1/objectives/${objective}/plan-drafts`, h).expect(200)).body
      .items as { id: string; coworkIntent: unknown }[];
    expect(list.find((d) => d.id === created.id)?.coworkIntent).toEqual({ prompt });
  });

  it('duplicate submissions and a retry after a lost acknowledgement draft and spend once', async () => {
    const prompt = `Plan the order export ${marker}-dup`;
    const v = await preview();
    const key = `cowork-${randomUUID()}`;
    const body = { intent: { prompt }, basis: v.basis };
    const before = calls.length;
    const [a, b] = await Promise.all([compose(body, alice, key), compose(body, alice, key)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).toBe(b.body.id);
    await waitDraft(a.body.id);
    // The acknowledgement was lost: the same request is sent again after the plan is ready.
    const again = await compose(body, alice, key).expect(201);
    expect(again.body.id).toBe(a.body.id);
    expect(await draftsWith(prompt)).toEqual([a.body.id]);
    const dispatches = await db.su.query(`SELECT 1 FROM plan_dispatches WHERE draft_id = $1`, [
      a.body.id,
    ]);
    expect(dispatches.rowCount).toBe(1);
    expect(calls.slice(before).filter((c) => requestOf(c) === prompt)).toHaveLength(1);
  });

  it('refuses an intent without basis (428) and a basis without intent; legacy stays valid', async () => {
    const prompt = `No basis ${marker}`;
    const r = await compose({ intent: { prompt } }).expect(428);
    expect(r.body.code).toBe('precondition_required');
    const v = await preview();
    expect((await compose({ basis: v.basis }).expect(400)).body.code).toBe('validation_failed');
    expect(
      (await compose({ intent: { prompt: '   ' }, basis: v.basis }).expect(400)).body.code,
    ).toBe('validation_failed');
    expect(
      (await compose({ intent: { prompt: 'x'.repeat(4001) }, basis: v.basis }).expect(400)).body
        .code,
    ).toBe('validation_failed');
    expect(
      (await compose({ intent: { prompt, modelRoute: GOOD }, basis: v.basis }).expect(400)).body
        .code,
    ).toBe('validation_failed');
    expect(await draftsWith(prompt)).toEqual([]);
    const legacy = PlanDraft.parse((await compose({}).expect(201)).body);
    expect(legacy.coworkIntent).toBeNull();
    expect(legacy.previewBasis).toBeNull();
    await waitDraft(legacy.id);
  });

  it('a changed policy after review blocks the stale action; nothing is drafted or spent', async () => {
    const prompt = `Stale policy ${marker}`;
    const v = await preview();
    await setPolicy({ maxDurationSeconds: 90 });
    const before = calls.length;
    const r = await compose({ intent: { prompt }, basis: v.basis }).expect(412);
    expect(r.body.code).toBe('precondition_failed');
    expect(r.body.detail).toMatch(/the execution policy changed/);
    expect(r.body.detail).toMatch(/planning limits changed/);
    expect(await draftsWith(prompt)).toEqual([]);
    // Reviewing again shows the new bounds, and that review drafts.
    const fresh = await preview();
    expect(fresh.basis?.limits.maxDurationSeconds).toBe(90);
    const ok = await compose({ intent: { prompt }, basis: fresh.basis }).expect(201);
    await waitDraft(ok.body.id);
    expect(calls.length).toBeGreaterThan(before);
    await setPolicy({});
  });

  it('a relinked project blocks a stale action', async () => {
    const prompt = `Stale project ${marker}`;
    const v = await preview();
    // Relinked away and back: the same selection, a different project revision.
    await link(p.commerceProject, otherObjective);
    expect((await compose({ intent: { prompt }, basis: v.basis }).expect(404)).body.code).toBe(
      'not_found',
    );
    await link(p.commerceProject, objective);
    const r = await compose({ intent: { prompt }, basis: v.basis }).expect(412);
    expect(r.body.detail).toMatch(/the project changed/);
    expect(await draftsWith(prompt)).toEqual([]);
  });

  it('a basis issued to someone else, or edited, is refused', async () => {
    const prompt = `Borrowed basis ${marker}`;
    const theirs = await preview(planner, dave);
    const borrowed = await compose({ intent: { prompt }, basis: theirs.basis }).expect(412);
    expect(borrowed.body.detail).toMatch(/not issued to you/);
    const mine = await preview();
    const edited = { ...mine.basis!, limits: { ...mine.basis!.limits, maxCostMicros: 1 } };
    expect((await compose({ intent: { prompt }, basis: edited }).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    // A basis for another planner does not carry over to this one.
    const other = await preview(downPlanner);
    expect((await compose({ intent: { prompt }, basis: other.basis }).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    expect(await draftsWith(prompt)).toEqual([]);
  });

  it('a failed planning call stays inspectable, and generating again keeps the prompt', async () => {
    const prompt = `Unreachable planner ${marker}`;
    const v = await preview(downPlanner);
    const created = PlanDraft.parse(
      (await compose({ intent: { prompt }, basis: v.basis, agentId: downPlanner }).expect(201))
        .body,
    );
    const failed = await waitDraft(created.id);
    expect(failed.status).toBe('failed');
    expect(failed.failureReason).toBeTruthy();
    expect(failed.coworkIntent).toEqual({ prompt });
    const retried = PlanDraft.parse(
      (await alice.post(`/v1/plan-drafts/${failed.id}/retry`, {}, ifm(failed.version)).expect(201))
        .body,
    );
    expect(retried.retryOf).toBe(failed.id);
    expect(retried.coworkIntent).toEqual({ prompt });
    expect(retried.previewBasis?.agentVersion).toBe(v.basis!.agentVersion);
    await waitDraft(retried.id);
  });

  it('nobody edits the pinned intent through the API', async () => {
    const [id] = await draftsWith(`Summarize this week's orders for the team ${marker}`);
    const d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
    const r = await alice
      .patch(`/v1/plan-drafts/${id}`, { coworkIntent: { prompt: 'changed' } }, ifm(d.version))
      .expect(400);
    expect(r.body.code).toBe('validation_failed');
    expect(
      PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body).coworkIntent
        ?.prompt,
    ).toContain(marker);
  });
});
