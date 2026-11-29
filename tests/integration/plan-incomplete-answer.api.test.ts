import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { ExecutionPolicy, Objective, PlanDraft, Project } from '@aicos/contracts';
import { createDb } from '@aicos/database';
import { signEnvelope, type ModelRequest, type ModelResponse } from '@aicos/agent-runtime';
import { createPlanningActivities } from '../../apps/worker/src/planning.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import {
  createTenant,
  startApi,
  TEST_ENVELOPE_KEY,
  type ApiClient,
  type TestApi,
} from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0107 §2: a planner answer the provider marked incomplete (`length`) is never a plan, even
 * when the text received parses as one; an empty answer neither. The generation fails with a
 * specific reason through the existing finish path (usage and route kept, one PlanDraftFailed,
 * Generate again offered); the same JSON with `stop`, or with no finish reason from a compatible
 * adapter, is reviewable. Cancellation racing the response and a repeated finish keep their
 * semantics. Real Keycloak users, PostgreSQL with RLS, Temporal and the planning worker.
 */
let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner = '';
let gatedPlanner = '';

const PLAN = JSON.stringify({
  tasks: [{ key: 'schema', title: 'Design the order schema', acceptanceCriteria: ['Reviewed'] }],
});
let answer: Partial<ModelResponse> = { content: PLAN };
/** Passes the scripted finish reason through, as a provider adapter does. */
class Finishing extends ScriptedModel {
  constructor() {
    super(() => ({}));
  }
  override async chat(_req: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return {
      content: '',
      toolCalls: [],
      promptTokens: 40,
      completionTokens: 60,
      durationMs: 1,
      ...answer,
    };
  }
}
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
class Gated extends Finishing {
  entered = deferred();
  gate = deferred();
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    this.entered.resolve();
    await this.gate.promise;
    return super.chat(req);
  }
}
const model = new Finishing();
const gated = new Gated();
const SCRIPTED = 'test:scripted';
const GATED = 'test:gated';
const taskQueue = `test-plan-incomplete-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
async function settled(id: string) {
  const end = Date.now() + 30_000;
  for (;;) {
    const d = await getDraft(id);
    if (d.status !== 'generating') return d;
    if (Date.now() > end) throw new Error('the plan did not settle');
    await new Promise((r) => setTimeout(r, 150));
  }
}
const create = async (agentId = planner) =>
  PlanDraft.parse(
    (
      await alice
        .post(
          `/v1/objectives/${objective.id}/plan-drafts`,
          { projectId: p.commerceProject, agentId },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
async function generate(a: Partial<ModelResponse>) {
  answer = a;
  return settled((await create()).id);
}
const rows = async (draftId: string) =>
  (
    await db.su.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM plan_draft_tasks WHERE draft_id = $1',
      [draftId],
    )
  ).rows[0]!.n;
const announced = async (draftId: string) =>
  (
    await db.su.query<{ event_type: string }>(
      `SELECT event_type FROM outbox_events WHERE aggregate_id = $1 AND event_type LIKE 'PlanDraft%'
        AND event_type IN ('PlanDraftReady', 'PlanDraftFailed') ORDER BY created_at`,
      [draftId],
    )
  ).rows.map((r) => r.event_type);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route) => (route === GATED ? gated : model));
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'plan-incomplete');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED, GATED],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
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
  planner = await agent('planner', SCRIPTED);
  gatedPlanner = await agent('gated-planner', GATED);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(
      `/v1/projects/${p.commerceProject}`,
      { objectiveId: objective.id },
      ifm(commerce.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  gated.gate.resolve();
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('a planner answer the provider marked incomplete (ADR-0107)', () => {
  let cut: ReturnType<typeof PlanDraft.parse>;

  it('schema-valid JSON with finish reason "length" proposes nothing and fails once', async () => {
    cut = await generate({ content: PLAN, finishReason: 'length' });
    expect(cut).toMatchObject({
      status: 'failed',
      modelRoute: SCRIPTED,
      usageMeasured: true,
      usage: { promptTokens: 40, completionTokens: 60 },
    });
    expect(cut.failureReason).toMatch(
      /^The planner stopped at its output limit \(finish reason "length"\) before finishing its answer/,
    );
    expect(cut.tasks).toEqual([]);
    expect(await rows(cut.id)).toBe(0);
    expect(await announced(cut.id)).toEqual(['PlanDraftFailed']);
  });

  it('the same JSON with "stop" is reviewable', async () => {
    const d = await generate({ content: PLAN, finishReason: 'stop' });
    expect(d.status, d.failureReason ?? '').toBe('ready');
    expect(d.tasks.map((t) => t.key)).toEqual(['schema']);
    expect(await rows(d.id)).toBe(1);
    expect(await announced(d.id)).toEqual(['PlanDraftReady']);
  });

  it('valid JSON with no finish reason (a compatible adapter that sends none) is reviewable', async () => {
    const d = await generate({ content: PLAN });
    expect(d.status, d.failureReason ?? '').toBe('ready');
    expect(await rows(d.id)).toBe(1);
  });

  it('an empty answer fails with its own reason', async () => {
    const d = await generate({ content: '  ', finishReason: 'stop' });
    expect(d.status).toBe('failed');
    expect(d.failureReason).toBe(
      'The planner returned an empty answer (finish reason "stop"); no task was proposed. Generate again.',
    );
    expect(d.usageMeasured).toBe(true);
    expect(await rows(d.id)).toBe(0);
    expect(await announced(d.id)).toEqual(['PlanDraftFailed']);
  });

  it('Generate again is offered for the cut-off plan and starts afresh', async () => {
    answer = { content: PLAN, finishReason: 'stop' };
    const res = await alice
      .post(
        `/v1/plan-drafts/${cut.id}/retry`,
        {},
        { ...h, 'If-Match': `"${cut.version}"`, 'Idempotency-Key': randomUUID() },
      )
      .expect(201);
    const next = await settled(PlanDraft.parse(res.body).id);
    expect(next).toMatchObject({ status: 'ready', retryOf: cut.id });
    expect((await getDraft(cut.id)).replacedBy).toBe(next.id);
  });

  it('a repeated finish changes nothing and calls no model', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 2 });
    try {
      const acts = createPlanningActivities({
        db: wdb,
        envelopeKey: TEST_ENVELOPE_KEY,
        modelFor: () => model,
        log: pino({ level: 'silent' }),
        loopbackIntegrations: true,
        secretKeyring: null,
      });
      const token = signEnvelope(
        { runId: cut.planningRunId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
        TEST_ENVELOPE_KEY,
      );
      const calls = model.calls;
      expect(await acts.generatePlanDraft(token)).toBe('already-finished');
      expect(await acts.failPlanDraft(token, 'late')).toBe('already-finished');
      expect(model.calls).toBe(calls);
      const after = await getDraft(cut.id);
      expect(after).toMatchObject({
        status: 'failed',
        failureReason: cut.failureReason,
        usage: cut.usage,
      });
      expect(await announced(cut.id)).toEqual(['PlanDraftFailed']);
    } finally {
      await wdb.destroy();
    }
  });

  it('cancelled while the call is in flight: the cut-off answer is neither a plan nor a failure', async () => {
    answer = { content: PLAN, finishReason: 'length' };
    const d = await create(gatedPlanner);
    await gated.entered.promise;
    const cur = await getDraft(d.id);
    await alice.post(`/v1/plan-drafts/${d.id}/cancel`, {}, ifm(cur.version)).expect(200);
    gated.gate.resolve();
    const end = Date.now() + 30_000;
    let usage = null as null | { generated: boolean };
    while (Date.now() < end) {
      const r = await db.su.query<{ generated: boolean }>(
        'SELECT generated_at IS NOT NULL AS generated FROM plan_drafts WHERE id = $1',
        [d.id],
      );
      usage = r.rows[0] ?? null;
      if (usage?.generated) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(usage?.generated).toBe(true);
    const after = await getDraft(d.id);
    expect(after).toMatchObject({
      status: 'cancelled',
      usage: { promptTokens: 40, completionTokens: 60 },
    });
    expect(after.failureReason).toBeNull();
    expect(await rows(d.id)).toBe(0);
    expect(await announced(d.id)).toEqual([]);
  });
});
