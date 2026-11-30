import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NativeConnection, Worker } from '@temporalio/worker';
import { ApplicationFailure } from '@temporalio/client';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  LedgerWorkerAvailability,
  ModelEndpoint,
  Objective,
  PlanDraft,
  Project,
  ProjectSpendLimit,
  RunPreview,
  SpendReconciliation,
  SpendReconciliationPreview,
} from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { SpendLedgerWorkers } from '../../apps/api/src/runtime/ledger-workers.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Reconciling ambiguous model-spend holds from provider usage records, and showing worker
 * availability and certain spend refusals before work starts (ADR-0083). Real PostgreSQL with
 * RLS, real Keycloak users, real Temporal, the real worker on the run-bound role and the real
 * OpenAI-compatible adapter against a local provider stand-in. The stand-in keeps each answer it
 * gives (like a provider retaining a completion) and serves it back at
 * `GET /<mode>/v1/chat/completions/<id>` in the retained receipt's format
 * (packages/agent-runtime/src/usage-record.test.ts); `forgot` keeps nothing.
 *
 * Tariff: 0 per 1k prompt tokens, 1000 micro-dollars per 1k completion tokens, so one call
 * reserves 4096 micros and a stored answer of 10 completion tokens costs 10.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustDave: ApiClient;
let worker: TestWorker | null = null;
let legacy: { stop(): Promise<void> } | null = null;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let ids: { dave: string };
let standIn: Server;
const posts: Record<string, number> = {};
const lookups: Record<string, number> = {};
/** What the stand-in provider retained, by response id. */
const retained = new Map<string, { model: string; prompt: number; completion: number }>();
const taskQueue = `test-recon-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const RESERVATION = 4096;
const R = {
  stored: 'openai-compatible:stored:m',
  forgot: 'openai-compatible:forgot:m',
  hang: 'openai-compatible:hang:m',
  paid: 'openai-compatible:paid:m',
  free: 'openai-compatible:free:m',
};
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function project(slug: string): Promise<string> {
  return Project.parse(
    (await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201))
      .body,
  ).id;
}
async function readyTask(projectId: string): Promise<string> {
  const t = await alice
    .post(
      `/v1/projects/${projectId}/tasks`,
      { title: `Task ${randomUUID().slice(0, 8)}`, description: 'Answer briefly.' },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id;
}
async function agent(slug: string, modelRoutes: string[]) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Answer in one short sentence.',
          allowedTools: ['task_details'],
          modelRoutes,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
const start = async (projectId: string, agentId: string) =>
  AgentRun.parse(
    (await alice.post(`/v1/tasks/${await readyTask(projectId)}/runs`, { agentId }, h).expect(202))
      .body,
  );
const finished = (id: string) =>
  waitForRun(alice, h['X-Tenant-Id']!, id, (r) => r.state !== 'queued' && r.state !== 'running');
const limit = async (projectId: string, who = alice) =>
  ProjectSpendLimit.parse(
    (await who.get(`/v1/projects/${projectId}/spend-limit`, h).expect(200)).body,
  );
async function setLimit(projectId: string, limitMicros: number | null) {
  const cur = await limit(projectId);
  return ProjectSpendLimit.parse(
    (
      await alice
        .put(`/v1/projects/${projectId}/spend-limit`, { limitMicros }, ifm(cur.version))
        .expect(200)
    ).body,
  );
}
const holdPath = (projectId: string, reservationId: string) =>
  `/v1/projects/${projectId}/spend-limit/holds/${reservationId}/reconciliation`;
const preview = async (projectId: string, reservationId: string) =>
  SpendReconciliationPreview.parse(
    await compareApiRead(alice.at(native.publicUrl), alice, holdPath(projectId, reservationId), h),
  );
const months = async (projectId: string) =>
  (
    await db.su.query<{ m: string; s: string; h: string }>(
      `SELECT to_char(month, 'YYYY-MM') AS m, settled_micros::text AS s, held_micros::text AS h
         FROM project_spend_months WHERE project_id = $1 ORDER BY month`,
      [projectId],
    )
  ).rows;
const reservation = async (id: string) =>
  (
    await db.su.query<{
      state: string;
      settled_micros: string | null;
      provider_response_id: string | null;
      exceeded_bound: boolean;
      attempt_key: string;
      run_id: string;
    }>(
      `SELECT state, settled_micros::text AS settled_micros, provider_response_id, exceeded_bound,
              attempt_key, run_id FROM model_spend_reservations WHERE id = $1`,
      [id],
    )
  ).rows[0]!;
const audits = async (reservationId: string) =>
  Number(
    (
      await db.su.query<{ n: string }>(
        `SELECT count(*) AS n FROM audit_events
          WHERE action = 'model_spend.reconciled' AND event_metadata->>'reservationId' = $1`,
        [reservationId],
      )
    ).rows[0]!.n,
  );

/**
 * A finished run whose call on `route` left an ambiguous hold; returns that hold. A timeout
 * falls back to the free route, so the run ends without further paid attempts.
 */
async function ambiguousHold(projectId: string, route: string) {
  const routes = route === R.hang ? [R.hang, R.free] : [route];
  const run = await start(projectId, await agent(`a-${randomUUID().slice(0, 8)}`, routes));
  await finished(run.id);
  const hold = (await limit(projectId)).holds.find(
    (x) => x.source.kind === 'task_run' && x.source.runId === run.id,
  );
  expect(hold?.state).toBe('ambiguous');
  return { run, hold: hold! };
}

/** The run-bound worker role with the given run in scope (and the ledger capability). */
async function asWorker<T>(runId: string, sql: string, args: unknown[] = []): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
      [h['X-Tenant-Id'], runId],
    );
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows[0] as T;
  } finally {
    await c.end();
  }
}
async function until(f: () => Promise<boolean>, what: string, timeoutMs = 40_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
async function plannerDraft(projectId: string, plannerId: string, expect = 201) {
  const objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: `Objective ${projectId}` }, h)
        .expect(201)
    ).body,
  );
  const proj = Project.parse((await alice.get(`/v1/projects/${projectId}`, h).expect(200)).body);
  if (proj.objectiveId !== objective.id)
    await alice
      .patch(`/v1/projects/${projectId}`, { objectiveId: objective.id }, ifm(proj.version))
      .expect(200);
  return alice
    .post(`/v1/objectives/${objective.id}/plan-drafts`, { projectId, agentId: plannerId }, h)
    .expect(expect);
}

/** A worker on the base queue only, as a release from before the spend ledger runs it. */
async function startLegacyWorker() {
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  const refuse = () => {
    throw ApplicationFailure.nonRetryable('legacy worker test double', 'Emulated');
  };
  const w = await Worker.create({
    connection,
    namespace: 'aicos',
    taskQueue,
    workflowsPath,
    activities: new Proxy({}, { get: () => refuse }),
    shutdownGraceTime: '2 seconds',
  });
  const running = w.run();
  return {
    async stop() {
      w.shutdown();
      await running;
      await connection.close();
    },
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
    TEMPORAL_LEDGER_TASK_QUEUE: taskQueue + '-ledger-v1',
  });
  rustDave = client(native.publicUrl, 'dave@alpha.test');
  api = await startApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'recon-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids = { dave: (await dave.get('/v1/me').expect(200)).body.id as string };
  const bobTenant = await createTenant(bob, 'recon-other');
  bh = { 'X-Tenant-Id': bobTenant };

  standIn = createServer((req, res) => {
    const [, mode = '', , , , id] = (req.url ?? '').split('/');
    const send = (status: number, body: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method === 'GET') {
      lookups[mode] = (lookups[mode] ?? 0) + 1;
      const rec = id ? retained.get(decodeURIComponent(id)) : undefined;
      if (!rec || mode === 'forgot') return send(404, { error: { message: 'not found' } });
      return send(200, {
        object: 'chat.completion',
        id: decodeURIComponent(id!),
        model: rec.model,
        created: 1_789_000_000,
        usage: {
          prompt_tokens: rec.prompt,
          completion_tokens: rec.completion,
          total_tokens: rec.prompt + rec.completion,
        },
        choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' } }],
      });
    }
    posts[mode] = (posts[mode] ?? 0) + 1;
    req.resume();
    req.on('end', () => {
      if (mode === 'hang') return setTimeout(() => send(200, {}), 30_000);
      if (mode === 'stored' || mode === 'forgot') {
        // The answer arrives without usage (a priced call cannot settle from it); the provider
        // keeps its own record of the completion, with usage.
        const rid = `chatcmpl-${randomUUID()}`;
        retained.set(rid, { model: 'm-2024-08-06', prompt: 30, completion: 10 });
        return send(200, { id: rid, choices: [{ message: { content: 'Done.' } }] });
      }
      send(200, {
        id: `chatcmpl-${randomUUID()}`,
        choices: [{ message: { content: 'Done.' } }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      });
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const [alias, completion] of [
    ['stored', 1000],
    ['forgot', 1000],
    ['hang', 1000],
    ['paid', 1000],
    ['free', 0],
  ] as const)
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias,
          baseUrl: `http://127.0.0.1:${port}/${alias}/v1`,
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: completion,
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
        allowedTools: ['task_details'],
        allowedModelRoutes: Object.values(R),
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 20_000,
        maxDurationSeconds: 120,
        maxCostMicros: 1_000_000,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await legacy?.stop();
  await worker?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

// ------------------------------------------------------------------ item 7
describe('worker availability and certain refusals before work starts', () => {
  let waitingRun: string;
  let pr: string;

  it('with only a legacy worker, the run preview and the plan form warn; work still queues', async () => {
    legacy = await startLegacyWorker();
    pr = await project('avail');
    const runner = await agent('avail-runner', [R.paid]);
    const taskId = await readyTask(pr);
    const pv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${runner}`, h).expect(200)).body,
    );
    expect(pv.ready).toBe(true);
    expect(pv.reasons).toContainEqual({
      code: 'ledger_worker_offline',
      blocking: false,
      message: expect.stringMatching(/can still queue/),
    });
    const form = LedgerWorkerAvailability.parse(
      (await dave.get(`/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`, h).expect(200)).body,
    );
    const nativeForm = await rustDave
      .get(`/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`, h)
      .expect(200);
    expect(nativeForm.body).toEqual(form);
    expect(form).toEqual({ state: 'offline', message: expect.stringMatching(/can still queue/) });
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`, bh)
      .expect(404);
    // Queuing is allowed: the run waits on the ledger queue, the plan waits too.
    const before = { ...posts };
    const run = AgentRun.parse(
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: runner }, h).expect(202)).body,
    );
    waitingRun = run.id;
    const planner = await agent('avail-planner', [R.free]);
    const d = PlanDraft.parse((await plannerDraft(pr, planner)).body);
    await sleep(2_000);
    expect(
      AgentRun.parse((await alice.get(`/v1/agent-runs/${run.id}`, h).expect(200)).body).state,
    ).toBe('queued');
    expect(
      PlanDraft.parse((await alice.get(`/v1/plan-drafts/${d.id}`, h).expect(200)).body).status,
    ).toBe('generating');
    expect({ ...posts }).toEqual(before);
  });

  it('a failed Temporal query reads as unknown, not as offline', async () => {
    const w = api.app.get(SpendLedgerWorkers) as unknown as {
      temporal: unknown;
      cached: unknown;
    };
    const unavailable = await startNative(db.runtimeUrl, { TEMPORAL_ADDRESS: '127.0.0.1:1' });
    const real = w.temporal;
    try {
      w.temporal = {
        workflowService: {
          describeTaskQueue: () => Promise.reject(new Error('14 UNAVAILABLE: no connection')),
        },
      };
      w.cached = null;
      const taskId = await readyTask(pr);
      const runner = await agent('unknown-runner', [R.paid]);
      const pv = RunPreview.parse(
        (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${runner}`, h).expect(200)).body,
      );
      expect(pv.reasons).toContainEqual({
        code: 'ledger_worker_unknown',
        blocking: false,
        message: expect.stringMatching(/unknown/),
      });
      expect(pv.reasons.some((r) => r.code === 'ledger_worker_offline')).toBe(false);
      const path = `/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`;
      const expected = await alice.get(path, h).expect(200);
      const result = await client(unavailable.publicUrl, 'alice@alpha.test')
        .get(path, h)
        .expect(200);
      expect(result.text).toBe(expected.text);
      expect(result.body.state).toBe('unknown');
    } finally {
      await stopNative(unavailable.child);
      w.temporal = real;
      w.cached = null;
    }
  });

  it('an exhausted paid-only plan creates no draft and sends no request; a free-only plan proceeds', async () => {
    const capped = await project('plan-capped');
    await setLimit(capped, 0);
    const before = { ...posts };
    const draftsBefore = Number(
      (
        await db.su.query<{ n: string }>(
          `SELECT count(*) AS n FROM plan_drafts WHERE project_id = $1`,
          [capped],
        )
      ).rows[0]!.n,
    );
    const paidPlanner = await agent('paid-planner', [R.paid, R.stored]);
    const refused = await plannerDraft(capped, paidPlanner, 409);
    expect(refused.body).toMatchObject({ code: 'project_spend_limit_exceeded' });
    expect(refused.body.detail).toMatch(/No plan draft was created and no model was called/);
    expect(
      Number(
        (
          await db.su.query<{ n: string }>(
            `SELECT count(*) AS n FROM plan_drafts WHERE project_id = $1`,
            [capped],
          )
        ).rows[0]!.n,
      ),
    ).toBe(draftsBefore);
    // A plan that may fall back to a free model is not provably unaffordable.
    const mixed = await agent('mixed-planner', [R.paid, R.free]);
    await plannerDraft(capped, mixed, 201);
    const freePlanner = await agent('free-planner', [R.free]);
    await plannerDraft(capped, freePlanner, 201);
    expect({ ...posts }).toEqual(before);
  });

  it('a returning capable worker clears the warning after the cache expires; queued work runs', async () => {
    worker = await startTestWorker(db, taskQueue, registry, { modelTimeoutMs: 2_000 });
    await legacy?.stop();
    legacy = null;
    const taskId = await readyTask(pr);
    const runner = await agent('back-runner', [R.paid]);
    await until(async () => {
      const pv = RunPreview.parse(
        (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${runner}`, h).expect(200)).body,
      );
      return !pv.reasons.some((r) => r.code.startsWith('ledger_worker_'));
    }, 'the warning to clear');
    expect(
      (await alice.get(`/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`, h).expect(200)).body,
    ).toEqual({ state: 'online', message: null });
    await until(async () => {
      const result = await rustDave
        .get(`/v1/tenants/${h['X-Tenant-Id']}/ledger-workers`, h)
        .expect(200);
      return result.body.state === 'online' && result.body.message === null;
    }, 'the native API to observe the ledger worker');
    const done = AgentRun.parse(await finished(waitingRun));
    expect(done.outcome).toBe('completed_unverified');
  }, 60_000);

  it('concurrent starts on the last reservation still make one paid call', async () => {
    const last = await project('last-call');
    await setLimit(last, RESERVATION);
    const a = await agent('race-a', [R.paid]);
    const before = posts.paid ?? 0;
    const [r1, r2] = await Promise.all([start(last, a), start(last, a)]);
    const ends = [AgentRun.parse(await finished(r1.id)), AgentRun.parse(await finished(r2.id))];
    expect(ends.map((r) => r.outcome).sort()).toEqual(['budget_exhausted', 'completed_unverified']);
    expect((posts.paid ?? 0) - before).toBe(1);
  }, 60_000);
});

// ------------------------------------------------------------------ item 2
describe('reconciling an ambiguous hold from the provider usage record', () => {
  it('a genuinely unmatchable timeout keeps its hold', async () => {
    const pr = await project('recon-timeout');
    await setLimit(pr, 3 * RESERVATION);
    const { hold } = await ambiguousHold(pr, R.hang);
    expect(hold.providerResponseId).toBeNull();
    const pv = await preview(pr, hold.reservationId);
    expect(pv).toMatchObject({
      matched: false,
      state: 'ambiguous',
      providerResponseId: null,
      unmatched: { code: 'no_provider_response' },
      usage: null,
      settlement: null,
    });
    const r = await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: 'chatcmpl-guess' }, h)
      .expect(409);
    expect(r.body).toMatchObject({ code: 'spend_reconciliation_unmatched' });
    expect((await reservation(hold.reservationId)).state).toBe('ambiguous');
    expect(await limit(pr)).toMatchObject({ settledMicros: 0, heldMicros: RESERVATION });
    expect(await audits(hold.reservationId)).toBe(0);
  });

  it('a provider that kept no record leaves the hold; an operator estimate is not accepted', async () => {
    const pr = await project('recon-forgot');
    const { hold } = await ambiguousHold(pr, R.forgot);
    expect(hold.providerResponseId).toMatch(/^chatcmpl-/);
    const pv = await preview(pr, hold.reservationId);
    expect(pv.unmatched?.code).toBe('provider_record_not_found');
    await alice
      .at(native.publicUrl)
      .post(
        holdPath(pr, hold.reservationId),
        { providerResponseId: hold.providerResponseId, promptTokens: 1, completionTokens: 1 },
        h,
      )
      .expect(400);
    await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: hold.providerResponseId }, h)
      .expect(409);
    expect((await reservation(hold.reservationId)).state).toBe('ambiguous');
  });

  it('previews the matched record and settles once; replay changes nothing', async () => {
    const pr = await project('recon-ok');
    await setLimit(pr, 3 * RESERVATION);
    const { hold } = await ambiguousHold(pr, R.stored);
    const rid = hold.providerResponseId!;
    expect((await reservation(hold.reservationId)).provider_response_id).toBe(rid);
    const ep = ModelEndpoint.parse(
      (
        await alice.get(`/v1/companies/${p.company}/model-endpoints`, h).expect(200)
      ).body.items.find((e: { alias: string }) => e.alias === 'stored'),
    );
    const pv = await preview(pr, hold.reservationId);
    expect(pv).toMatchObject({
      matched: true,
      unmatched: null,
      month: (await limit(pr)).month,
      reservedMicros: RESERVATION,
      endpoint: { alias: 'stored', baseUrl: ep.baseUrl, version: ep.version },
      tariff: { promptPer1kMicros: 0, completionPer1kMicros: 1000, outputTokenBound: 4096 },
      usage: { providerResponseId: rid, providerModel: 'm-2024-08-06', completionTokens: 10 },
      settlement: {
        settledMicros: 10,
        availableChangeMicros: RESERVATION - 10,
        exceededBound: false,
      },
      available: {
        limitMicros: 3 * RESERVATION,
        beforeMicros: 2 * RESERVATION,
        afterMicros: 3 * RESERVATION - 10,
      },
    });
    // Nothing changed by looking.
    expect(await limit(pr)).toMatchObject({ settledMicros: 0, heldMicros: RESERVATION });

    // Members without spend-management authority, other tenants and stale evidence are refused.
    await dave.get(holdPath(pr, hold.reservationId), h).expect(403);
    await dave
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, h)
      .expect(403);
    await bob.get(holdPath(pr, hold.reservationId), bh).expect(404);
    await bob
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, bh)
      .expect(404);
    await bob
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, h)
      .expect(404);
    const wrong = await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: 'chatcmpl-other' }, h)
      .expect(409);
    expect(wrong.body).toMatchObject({ code: 'spend_reconciliation_conflict' });
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: h['X-Tenant-Id'] }, (c) =>
        c.query(`SELECT auth.model_spend_reconcile($1, $2, 'm', 30, 10, NULL)`, [
          hold.reservationId,
          rid,
        ]),
      ),
    ).rejects.toThrow(/owner or admin/);

    const done = SpendReconciliation.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, h)
          .expect(200)
      ).body,
    );
    expect(done).toMatchObject({
      outcome: 'settled',
      providerResponseId: rid,
      promptTokens: 30,
      completionTokens: 10,
      reservedMicros: RESERVATION,
      settledMicros: 10,
      exceededBound: false,
      endpointVersion: ep.version,
    });
    expect(await reservation(hold.reservationId)).toMatchObject({
      state: 'settled',
      settled_micros: '10',
    });
    const after = await limit(pr);
    expect(after).toMatchObject({
      settledMicros: 10,
      heldMicros: 0,
      availableMicros: 3 * RESERVATION - 10,
    });
    expect(after.holds).toEqual([]);
    expect(await audits(hold.reservationId)).toBe(1);

    // Replay: the first reconciliation, no second debit, no second audit record.
    const again = SpendReconciliation.parse(
      (
        await alice
          .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, h)
          .expect(200)
      ).body,
    );
    expect(again).toMatchObject({
      outcome: 'already_reconciled',
      reconciliationId: done.reconciliationId,
    });
    expect(await months(pr)).toEqual([{ m: after.month, s: '10', h: '0' }]);
    expect(await audits(hold.reservationId)).toBe(1);

    // The same receipt cannot settle another attempt.
    const runId = (await reservation(hold.reservationId)).run_id;
    const dup = randomUUID();
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `INSERT INTO model_spend_reservations (id, tenant_id, company_id, project_id, month, run_kind, run_id,
         agent_run_id, attempt_key, step, attempt, route, endpoint_version, prompt_per_1k_micros,
         completion_per_1k_micros, prompt_token_bound, output_token_bound, reserved_micros, state,
         resolved_at, note)
       VALUES ($1, $2, $3, $4, date_trunc('month', now() AT TIME ZONE 'UTC')::date, 'task_run', $5, $5,
               $6, '901', 1, $7, $8, 0, 1000, 100, 4096, 4096, 'ambiguous', now(), 'arranged')`,
      [dup, h['X-Tenant-Id'], p.company, pr, runId, `${runId}:901:1:1`, R.stored, ep.version],
    );
    await db.su.query(
      `UPDATE project_spend_months SET held_micros = held_micros + 4096 WHERE project_id = $1`,
      [pr],
    );
    await db.su.query(
      `UPDATE model_spend_reservations SET provider_response_id = $2 WHERE id = $1`,
      [dup, rid],
    );
    await db.su.query('COMMIT');
    const reused = await alice
      .at(native.publicUrl)
      .post(holdPath(pr, dup), { providerResponseId: rid }, h)
      .expect(409);
    expect(reused.body).toMatchObject({ code: 'spend_reconciliation_conflict' });
    expect(reused.body.detail).toMatch(/settles one call only/);
    expect((await reservation(dup)).state).toBe('ambiguous');
  });

  it('operator and late worker settlement race: one debit', async () => {
    const pr = await project('recon-race');
    const { hold } = await ambiguousHold(pr, R.stored);
    const rid = hold.providerResponseId!;
    const r = await reservation(hold.reservationId);
    const key = r.attempt_key.slice(r.run_id.length + 1);
    const month = (await limit(pr)).month;
    // Hold the month head so both arrive while it is locked, then let them go together.
    const gate = new pg.Client({ connectionString: db.superUrl });
    await gate.connect();
    await gate.query('BEGIN');
    await gate.query(
      `SELECT 1 FROM project_spend_months WHERE project_id = $1 AND month = $2::date FOR UPDATE`,
      [pr, `${month}-01`],
    );
    const operator = Promise.resolve(
      alice
        .at(native.publicUrl)
        .post(holdPath(pr, hold.reservationId), { providerResponseId: rid }, h),
    );
    const late = asWorker<{ r: { outcome: string } }>(
      r.run_id,
      `SELECT auth.model_spend_settle($1, 30, 10) AS r`,
      [key],
    );
    await sleep(1_000);
    await gate.query('COMMIT');
    await gate.end();
    const [op, w] = await Promise.all([operator, late]);
    const operatorWon = op.status === 200;
    expect(operatorWon ? w.r.outcome : 'settled').toBe(operatorWon ? 'already_settled' : 'settled');
    if (!operatorWon) expect(op.status).toBe(409);
    expect(await months(pr)).toEqual([{ m: month, s: '10', h: '0' }]);
    expect(await audits(hold.reservationId)).toBe(operatorWon ? 1 : 0);
  });

  it('a worker settlement with different usage conflicts with the provider record', async () => {
    const pr = await project('recon-conflict');
    const { hold } = await ambiguousHold(pr, R.stored);
    const r = await reservation(hold.reservationId);
    const late = await asWorker<{ r: { outcome: string } }>(
      r.run_id,
      `SELECT auth.model_spend_settle($1, 30, 99) AS r`,
      [r.attempt_key.slice(r.run_id.length + 1)],
    );
    expect(late.r.outcome).toBe('settled');
    // The hold is no longer ambiguous; the ledger function refuses the conflicting evidence.
    const res = await alice.get(holdPath(pr, hold.reservationId), h).expect(200);
    expect(res.body.unmatched.code).toBe('not_ambiguous');
    const ev = (
      await db.su.query<{ v: number }>(
        `SELECT endpoint_version AS v FROM model_spend_reservations WHERE id = $1`,
        [hold.reservationId],
      )
    ).rows[0]!.v;
    const c2 = await asRuntime(
      db.runtimeUrl,
      { userId: (await alice.get('/v1/me').expect(200)).body.id, tenantId: h['X-Tenant-Id'] },
      (cl) =>
        cl.query<{ r: { outcome: string } }>(
          `SELECT auth.model_spend_reconcile($1, $2, 'm-2024-08-06', 30, 10, $3) AS r`,
          [hold.reservationId, hold.providerResponseId, ev],
        ),
    );
    expect(c2.rows[0]!.r.outcome).toBe('conflicting_usage');
    await alice
      .at(native.publicUrl)
      .post(holdPath(pr, hold.reservationId), { providerResponseId: hold.providerResponseId }, h)
      .expect(409);
    expect(await months(pr)).toEqual([{ m: (await limit(pr)).month, s: '99', h: '0' }]);
  });

  it('a changed endpoint is not the one the call was authorized on', async () => {
    const pr = await project('recon-endpoint');
    const { hold } = await ambiguousHold(pr, R.stored);
    const list = (await alice.get(`/v1/companies/${p.company}/model-endpoints`, h).expect(200)).body
      .items as { id: string; alias: string; version: number; baseUrl: string }[];
    const ep = list.find((e) => e.alias === 'stored')!;
    await alice
      .patch(
        `/v1/model-endpoints/${ep.id}`,
        { baseUrl: ep.baseUrl.replace('/stored/', '/stored-moved/') },
        ifm(ep.version),
      )
      .expect(200);
    try {
      const pv = await preview(pr, hold.reservationId);
      expect(pv).toMatchObject({
        matched: false,
        endpoint: null,
        unmatched: { code: 'endpoint_changed' },
      });
      const r = await alice
        .at(native.publicUrl)
        .post(holdPath(pr, hold.reservationId), { providerResponseId: hold.providerResponseId }, h)
        .expect(409);
      expect(r.body.code).toBe('spend_reconciliation_unmatched');
      expect(r.body.detail).toMatch(/endpoint was changed or removed/);
      expect((await reservation(hold.reservationId)).state).toBe('ambiguous');
    } finally {
      const now = (await alice.get(`/v1/model-endpoints/${ep.id}`, h).expect(200)).body;
      await alice
        .patch(`/v1/model-endpoints/${ep.id}`, { baseUrl: ep.baseUrl }, ifm(now.version))
        .expect(200);
    }
  });

  it('settles in the original UTC month across rollover and keeps overrun handling', async () => {
    const pr = await project('recon-rollover');
    const { run } = await ambiguousHold(pr, R.stored);
    const cur = await limit(pr);
    const prev = (
      await db.su.query<{ m: string }>(
        `SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date::text AS m`,
      )
    ).rows[0]!.m;
    const ev = (
      await db.su.query<{ v: number }>(
        `SELECT version AS v FROM model_endpoints WHERE alias = 'stored' AND company_id = $1`,
        [p.company],
      )
    ).rows[0]!.v;
    const old = randomUUID();
    const rid = `chatcmpl-prev-${randomUUID()}`;
    retained.set(rid, { model: 'm', prompt: 30, completion: 5_000 }); // above the 4096 bound
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, settled_micros, held_micros, calls)
       VALUES ($1, $2, $3, $4::date, 100, 4096, 2)`,
      [h['X-Tenant-Id'], p.company, pr, prev],
    );
    await db.su.query(
      `INSERT INTO model_spend_reservations (id, tenant_id, company_id, project_id, month, run_kind, run_id,
         agent_run_id, attempt_key, step, attempt, route, endpoint_version, prompt_per_1k_micros,
         completion_per_1k_micros, prompt_token_bound, output_token_bound, reserved_micros, state,
         resolved_at, note, provider_response_id, created_at)
       VALUES ($1, $2, $3, $4, $5::date, 'task_run', $6, $6, $7, '802', 1, $8, $9, 0, 1000, 100, 4096,
               4096, 'ambiguous', $5::date + interval '27 days', 'arranged', $10, $5::date + interval '27 days')`,
      [old, h['X-Tenant-Id'], p.company, pr, prev, run.id, `${run.id}:802:1:1`, R.stored, ev, rid],
    );
    await db.su.query('COMMIT');
    await setLimit(pr, 1_000_000);
    const pv = await preview(pr, old);
    expect(pv).toMatchObject({
      matched: true,
      month: prev.slice(0, 7),
      settlement: {
        settledMicros: 5_000,
        availableChangeMicros: RESERVATION - 5_000,
        exceededBound: true,
      },
      available: null, // the limit set this month does not bind last month
    });
    const done = SpendReconciliation.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(holdPath(pr, old), { providerResponseId: rid }, h)
          .expect(200)
      ).body,
    );
    expect(done).toMatchObject({
      month: prev.slice(0, 7),
      settledMicros: 5_000,
      exceededBound: true,
    });
    expect(await reservation(old)).toMatchObject({ state: 'settled', exceeded_bound: true });
    expect(await months(pr)).toEqual([
      { m: prev.slice(0, 7), s: '5100', h: '0' },
      { m: cur.month, s: '0', h: String(RESERVATION) },
    ]);
  });
});
