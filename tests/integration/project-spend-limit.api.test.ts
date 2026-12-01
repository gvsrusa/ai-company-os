import { startRuntimeApi, type RuntimeApi } from '../support/runtime-api.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  MonthlyUsage,
  Objective,
  PlanDraft,
  Project,
  ProjectSpendLimit,
  RunPreview,
} from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  UnboundedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Enforced monthly project model-spend limits (ADR-0069). Real Keycloak users, real PostgreSQL
 * with RLS, real Temporal, the real worker activities on the run-bound aicos_worker role and the
 * real OpenAI-compatible adapter against a local model stand-in that counts every request it
 * receives. Assertions are on provider call counts as well as on the ledger.
 *
 * Tariff of the paid stand-in endpoints: 0 per 1k prompt tokens and 1000 micro-dollars per 1k
 * completion tokens, so one call's reservation is exactly its output ceiling (4096 micros) and
 * a settled call costs its completion tokens (10 micros).
 */
let db: TestDatabase;
let api: RuntimeApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let standIn: Server;
const calls: Record<string, number> = {};
const scripted = new UnboundedModel(() => ({ content: 'Scripted answer.' }));
const taskQueue = `test-spend-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const RESERVATION = 4096;

const R = {
  paid: 'openai-compatible:paid:m',
  slow: 'openai-compatible:slow:m',
  hang: 'openai-compatible:hang:m',
  free: 'openai-compatible:free:m',
  unbounded: 'openai-compatible:unbounded:m',
};

const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });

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

async function agent(slug: string, modelRoutes: string[], workerPoolId: string | null = null) {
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
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

const start = async (projectId: string, agentId: string, who = rustAlice) => {
  const taskId = await readyTask(projectId);
  return AgentRun.parse(
    (await who.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
};

const finished = (id: string) =>
  waitForRun(
    alice,
    h['X-Tenant-Id']!,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
  ).then((r) => AgentRun.parse(r));

const limit = async (projectId: string, who = rustAlice) =>
  ProjectSpendLimit.parse(
    (await who.get(`/v1/projects/${projectId}/spend-limit`, h).expect(200)).body,
  );

async function setLimit(projectId: string, limitMicros: number | null) {
  const cur = await limit(projectId);
  return ProjectSpendLimit.parse(
    (
      await rustAlice
        .put(`/v1/projects/${projectId}/spend-limit`, { limitMicros }, ifm(cur.version))
        .expect(200)
    ).body,
  );
}

const reservations = async (projectId: string) =>
  (
    await db.su.query<{
      attempt_key: string;
      state: string;
      reserved_micros: string;
      settled_micros: string | null;
      route: string;
      run_kind: string;
      month: string;
    }>(
      `SELECT attempt_key, state, reserved_micros, settled_micros, route, run_kind,
              to_char(month, 'YYYY-MM') AS month
         FROM model_spend_reservations WHERE project_id = $1 ORDER BY created_at, attempt_key`,
      [projectId],
    )
  ).rows;

/** The run-bound worker role with the given run in scope, committed. */
async function asWorker<T>(
  runId: string,
  sql: string,
  args: unknown[] = [],
  beforeCommit?: (row: T) => Promise<void>,
): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [h['X-Tenant-Id'], runId],
    );
    const r = await c.query(sql, args);
    await beforeCommit?.(r.rows[0] as T);
    await c.query('COMMIT');
    return r.rows[0] as T;
  } finally {
    await c.end();
  }
}

async function until(f: () => Promise<boolean>, what: string, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRuntimeApi(db, { taskQueue });
  // TEST-ONLY: `unbounded` is a paid endpoint served by the scripted model, which cannot bound
  // its usage; every other route goes to the production registry (real adapter, local stand-in).
  worker = await startTestWorker(
    db,
    taskQueue,
    (route, ctx) => (route === R.unbounded ? scripted : registry(route, ctx)),
    { modelTimeoutMs: 2_500 },
  );
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'spend-limit-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'spend-limit-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };

  // The local model stand-in: /<mode>/v1/chat/completions, counted per mode on arrival.
  standIn = createServer((req, res) => {
    const mode = req.url?.split('/')[1] ?? '';
    calls[mode] = (calls[mode] ?? 0) + 1;
    req.resume();
    req.on('end', () => {
      const answer = () => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: 'Done.' } }],
            usage: { prompt_tokens: 30, completion_tokens: 10 },
          }),
        );
      };
      if (mode === 'slow') setTimeout(answer, 1_200);
      else if (mode === 'hang') setTimeout(answer, 30_000);
      else answer();
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const [alias, completion] of [
    ['paid', 1000],
    ['slow', 1000],
    ['hang', 1000],
    ['free', 0],
    ['unbounded', 1000],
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
});
afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

describe('the hard limit is the founder’s control', () => {
  it('owners and admins set it with If-Match; members read; other tenants see nothing', async () => {
    const pr = await project('limit-edit');
    const none = await limit(pr, client(native.publicUrl, 'dave@alpha.test'));
    expect(none).toMatchObject({
      limitMicros: null,
      effectiveMonth: null,
      activeThisMonth: false,
      version: 0,
      availableMicros: null,
      holds: [],
    });
    await dave.put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 5 }, ifm(0)).expect(403);
    await rustAlice.put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 5 }, h).expect(428);
    await rustAlice.put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 5 }, ifm(3)).expect(412);
    await rustAlice.put(`/v1/projects/${pr}/spend-limit`, { limitMicros: -1 }, ifm(0)).expect(400);
    await alice
      .put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 5, projectId: pr }, ifm(0))
      .expect(400);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/projects/${pr}/spend-limit`, bh)
      .expect(404);
    await bob.put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 5 }, ifm(0, bh)).expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/projects/${pr}/spend-limit`, h)
      .expect(404);

    // The new definer must enforce scope and membership even without the API's role checks.
    const member = (
      await db.su.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'member'`,
        [h['X-Tenant-Id']],
      )
    ).rows[0]!.user_id;
    const otherOwner = (
      await db.su.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner'`,
        [bh['X-Tenant-Id']],
      )
    ).rows[0]!.user_id;
    const lockMonth = (tenantId: string, userId: string) =>
      asRuntime(db.runtimeUrl, { tenantId, userId }, (c) =>
        c.query('SELECT auth.lock_project_spend_month($1, $2)', [p.company, pr]),
      );
    await expect(lockMonth(h['X-Tenant-Id']!, member)).rejects.toMatchObject({ code: '42501' });
    await expect(lockMonth(h['X-Tenant-Id']!, otherOwner)).rejects.toMatchObject({ code: '42501' });
    await expect(lockMonth(bh['X-Tenant-Id']!, otherOwner)).rejects.toMatchObject({
      code: '23503',
    });

    const path = `/v1/projects/${pr}/spend-limit`;
    const results = await Promise.all(
      [alice, rustAlice].map((who) => who.put(path, { limitMicros: 5_000 }, ifm(0))),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 412]);
    const set = ProjectSpendLimit.parse(results.find((r) => r.status === 200)!.body);
    const [reference, result] = await Promise.all(
      [alice, rustAlice].map((who) => who.get(path, h).expect(200)),
    );
    expect(result.text).toBe(reference.text);
    expect(result.headers.etag).toBe(reference.headers.etag);
    const month = new Date().toISOString().slice(0, 7);
    expect(set).toMatchObject({
      limitMicros: 5_000,
      effectiveMonth: month,
      activeThisMonth: true,
      deferral: null,
      version: 1,
      month,
      settledMicros: 0,
      heldMicros: 0,
      availableMicros: 5_000,
    });
    const cleared = await setLimit(pr, null);
    expect(cleared).toMatchObject({ limitMicros: null, activeThisMonth: false, version: 2 });
    const audit = await db.su.query<{ m: Record<string, unknown> }>(
      `SELECT event_metadata AS m FROM audit_events
        WHERE action = 'project_spend_limit.updated' AND resource_id = $1 ORDER BY created_at`,
      [pr],
    );
    expect(audit.rows.map((r) => r.m)).toMatchObject([
      { from: 0, to: 1, previousLimitMicros: null, limitMicros: 5_000, effectiveMonth: month },
      { from: 1, to: 2, previousLimitMicros: 5_000, limitMicros: null },
    ]);
  });
});

describe('admission before any network I/O', () => {
  it.each([true, false])(
    'serializes a limit edit with an uncommitted reservation (existing limit: %s)',
    async (existingLimit) => {
      const pr = await project(existingLimit ? 'limit-reduction-race' : 'limit-activation-race');
      if (existingLimit) await setLimit(pr, RESERVATION);
      const before = await limit(pr);
      // A queued run on a dedicated, unpolled queue lets the test control its reservations.
      const manualApi = await startRuntimeApi(db, { taskQueue: `manual-spend-${randomUUID()}` });
      let runId: string | undefined;
      try {
        const run = await start(
          pr,
          await agent(existingLimit ? 'reduction-racer' : 'activation-racer', [R.paid]),
          await manualApi.as('alice@alpha.test'),
        );
        runId = run.id;
        const pending = Promise.withResolvers<boolean>();
        let editDone = false;
        const editing = pending.promise
          .then(() =>
            rustAlice.put(
              `/v1/projects/${pr}/spend-limit`,
              { limitMicros: 0 },
              ifm(before.version),
            ),
          )
          .finally(() => {
            editDone = true;
          });
        const reserving = asWorker<{ r: { outcome: string }; pid: number }>(
          run.id,
          `SELECT auth.model_spend_reserve('1:1:1', '1', 1, $1, NULL, 0, 1000, 100, 4096, NULL, false) AS r,
                  pg_backend_pid() AS pid`,
          [R.paid],
          async ({ pid }) => {
            pending.resolve(true);
            // Keep the reservation uncommitted until PUT is blocked on it (or wrongly finishes).
            await until(
              async () =>
                editDone ||
                (
                  await db.su.query<{ blocked: boolean }>(
                    `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                  WHERE usename = 'app_runtime' AND $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
                    [pid],
                  )
                ).rows[0]!.blocked,
              'the concurrent limit edit',
            );
          },
        );
        const [reservation, edit] = await Promise.all([reserving, editing]);
        // Only the reservation fits: the competing edit must be refused after the hold commits.
        expect(reservation.r.outcome).toBe('reserved');
        expect(edit.status).toBe(409);
        expect(edit.body.code).toBe('spend_limit_below_obligations');
        const view = await limit(pr);
        expect(view).toMatchObject({
          limitMicros: before.limitMicros,
          version: before.version,
          settledMicros: 0,
          heldMicros: RESERVATION,
        });
        if (view.limitMicros !== null)
          expect(view.settledMicros + view.heldMicros).toBeLessThanOrEqual(view.limitMicros);
      } finally {
        if (runId)
          await manualApi.temporal.workflow
            .getHandle(`agent-run-${runId}`)
            .terminate('test cleanup')
            .catch(() => undefined);
        await manualApi.close();
      }
    },
  );

  it('two runs compete for the final micro-dollars: exactly one provider call', async () => {
    const pr = await project('final-micros');
    await setLimit(pr, RESERVATION);
    const a = await agent('racer', [R.slow]);
    const before = calls.slow ?? 0;
    const [r1, r2] = await Promise.all([start(pr, a), start(pr, a)]);
    const done = await Promise.all([finished(r1.id), finished(r2.id)]);
    expect((calls.slow ?? 0) - before).toBe(1);
    expect(done.map((d) => d.outcome).sort()).toEqual(['budget_exhausted', 'completed_unverified']);
    expect(done.find((d) => d.outcome === 'budget_exhausted')?.failureReason).toMatch(
      /project_spend_limit_exceeded/,
    );
    const view = await limit(pr);
    expect(view).toMatchObject({
      settledMicros: 10,
      heldMicros: 0,
      availableMicros: RESERVATION - 10,
      holds: [],
    });
    expect(
      (await reservations(pr)).map((x) => [x.state, x.reserved_micros, x.settled_micros]),
    ).toEqual([['settled', String(RESERVATION), '10']]);
    // A reduction below what the month already settled or holds is refused.
    const low = await rustAlice
      .put(`/v1/projects/${pr}/spend-limit`, { limitMicros: 9 }, ifm(view.version))
      .expect(409);
    expect(low.body.code).toBe('spend_limit_below_obligations');
  });

  it('a planning run and a task run race for the same final micro-dollars: one call', async () => {
    const pr = await project('plan-race');
    await setLimit(pr, RESERVATION);
    const objective = Objective.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/objectives`, { title: 'Race objective' }, h)
          .expect(201)
      ).body,
    );
    const proj = Project.parse((await alice.get(`/v1/projects/${pr}`, h).expect(200)).body);
    await alice
      .patch(`/v1/projects/${pr}`, { objectiveId: objective.id }, ifm(proj.version))
      .expect(200);
    const planner = await agent('race-planner', [R.slow]);
    const runner = await agent('race-runner', [R.slow]);
    const before = calls.slow ?? 0;
    const [draft, run] = await Promise.all([
      alice
        .post(`/v1/objectives/${objective.id}/plan-drafts`, { projectId: pr, agentId: planner }, h)
        .expect(201),
      start(pr, runner),
    ]);
    const draftId = PlanDraft.parse(draft.body).id;
    let d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draftId}`, h)).body);
    await until(async () => {
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draftId}`, h)).body);
      return d.status !== 'draft' && d.status !== 'generating';
    }, 'the plan draft');
    const r = await finished(run.id);
    expect((calls.slow ?? 0) - before).toBe(1);
    // Both ended; exactly one was refused before sending, the other was metered (even though
    // "Done." is not a valid plan, the planner's paid answer is settled).
    expect(d.status).toBe('failed');
    const refused = [
      /project_spend_limit_exceeded/.test(d.failureReason ?? ''),
      /project_spend_limit_exceeded/.test(r.failureReason ?? ''),
    ];
    expect(refused.filter(Boolean)).toHaveLength(1);
    const rows = await reservations(pr);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'settled', settled_micros: '10' });
  });

  it('a zero cap makes no paid call; free local inference still runs', async () => {
    const pr = await project('zero-cap');
    await setLimit(pr, 0);
    const paid = await agent('zero-paid', [R.paid]);
    const free = await agent('zero-free', [R.free]);
    const taskId = await readyTask(pr);
    const preview = RunPreview.parse(
      await compareApiRead(rustAlice, alice, `/v1/tasks/${taskId}/run-preview?agentId=${paid}`, h),
    );
    expect(preview.ready).toBe(false);
    expect(preview.reasons.find((x) => x.code === 'spend_limit_exhausted')).toMatchObject({
      blocking: true,
    });
    const before = { paid: calls.paid ?? 0, free: calls.free ?? 0 };
    const refused = await rustAlice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: paid }, h)
      .expect(409);
    expect(refused.body.code).toBe('project_spend_limit_exceeded');
    const ok = await finished((await start(pr, free)).id);
    expect(ok.outcome).toBe('completed_unverified');
    expect((calls.paid ?? 0) - before.paid).toBe(0);
    expect((calls.free ?? 0) - before.free).toBe(1);

    // A paid-only planner is refused before its draft exists (ADR-0083); nothing is sent.
    const objective = Objective.parse(
      (await alice.post(`/v1/companies/${p.company}/objectives`, { title: 'Zero' }, h)).body,
    );
    const proj = Project.parse((await alice.get(`/v1/projects/${pr}`, h)).body);
    await alice.patch(`/v1/projects/${pr}`, { objectiveId: objective.id }, ifm(proj.version));
    const plan = await alice
      .post(`/v1/objectives/${objective.id}/plan-drafts`, { projectId: pr, agentId: paid }, h)
      .expect(409);
    expect(plan.body.code).toBe('project_spend_limit_exceeded');
    const drafts = await db.su.query(`SELECT 1 FROM plan_drafts WHERE project_id = $1`, [pr]);
    expect(drafts.rowCount).toBe(0);
    expect((calls.paid ?? 0) - before.paid).toBe(0);
    expect((await reservations(pr)).map((x) => [x.route, x.state, x.reserved_micros])).toEqual([
      [R.free, 'settled', '0'],
    ]);
  });

  it('refuses a paid route whose usage cannot be bounded, before calling it', async () => {
    const pr = await project('unbounded');
    await setLimit(pr, 1_000_000);
    const before = scripted.calls;
    const run = await finished((await start(pr, await agent('unbounded', [R.unbounded]))).id);
    expect(run.outcome).toBe('failed');
    expect(run.failureReason).toMatch(/model_cost_unbounded/);
    expect(scripted.calls - before).toBe(0);
    expect(await reservations(pr)).toEqual([]);
  });

  it('refuses paid private-pool routes on a capped project before enqueue', async () => {
    const pr = await project('pool-capped');
    await setLimit(pr, 1_000_000);
    const poolId = (
      await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Laptop' }, h).expect(201)
    ).body.id as string;
    const paidOnPool = await agent('pool-paid', [R.paid], poolId);
    const freeOnPool = await agent('pool-free', [R.free], poolId);
    const taskId = await readyTask(pr);
    const pv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${paidOnPool}`, h)).body,
    );
    expect(pv.reasons.find((x) => x.code === 'pool_paid_route_capped')).toMatchObject({
      blocking: true,
    });
    const r = await rustAlice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: paidOnPool }, h)
      .expect(409);
    expect(r.body.code).toBe('model_cost_unbounded');
    const fv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${freeOnPool}`, h)).body,
    );
    expect(fv.reasons.map((x) => x.code)).not.toContain('pool_paid_route_capped');
    expect(await reservations(pr)).toEqual([]);
  });
});

describe('settlement and uncertainty', () => {
  it('a timeout keeps its full hold; the paid fallback gets its own; both count', async () => {
    const pr = await project('fallback');
    await setLimit(pr, 3 * RESERVATION);
    const before = { hang: calls.hang ?? 0, paid: calls.paid ?? 0 };
    const run = await finished((await start(pr, await agent('fallback', [R.hang, R.paid]))).id);
    expect(run.outcome).toBe('completed_unverified');
    expect({
      hang: (calls.hang ?? 0) - before.hang,
      paid: (calls.paid ?? 0) - before.paid,
    }).toEqual({
      hang: 1,
      paid: 1,
    });
    const rows = await reservations(pr);
    expect(rows.map((x) => [x.route, x.state, x.reserved_micros, x.settled_micros])).toEqual([
      [R.hang, 'ambiguous', String(RESERVATION), null],
      [R.paid, 'settled', String(RESERVATION), '10'],
    ]);
    const view = await limit(pr);
    expect(view).toMatchObject({
      settledMicros: 10,
      heldMicros: RESERVATION,
      availableMicros: 2 * RESERVATION - 10,
    });
    expect(view.holds).toEqual([
      expect.objectContaining({
        state: 'ambiguous',
        reservedMicros: RESERVATION,
        route: R.hang,
        source: expect.objectContaining({ kind: 'task_run', runId: run.id }),
      }),
    ]);
    // Settling the same call again changes nothing (exactly once).
    const key = rows[1]!.attempt_key.slice(run.id.length + 1);
    const again = await asWorker<{ r: { outcome: string; settledMicros: number } }>(
      run.id,
      `SELECT auth.model_spend_settle($1, 30, 10) AS r`,
      [key],
    );
    expect(again.r).toMatchObject({ outcome: 'already_settled', settledMicros: 10 });
    expect(await limit(pr)).toMatchObject({ settledMicros: 10, heldMicros: RESERVATION });
  });

  it('a hold authorized before a crash stays in full, ambiguous; activation then waits a month', async () => {
    const pr = await project('crash');
    const run = await start(pr, await agent('crasher', [R.hang]));
    await until(
      async () => (await reservations(pr)).some((x) => x.state === 'held'),
      'the first hold',
    );
    // Another worker process authorized a call for this run and crashed before settling it.
    const crashed = await asWorker<{ r: { outcome: string } }>(
      run.id,
      `SELECT auth.model_spend_reserve('900:1:1', '900', 1, $1, NULL, 0, 1000, 100, 4096, NULL, false) AS r`,
      [R.hang],
    );
    expect(crashed.r.outcome).toBe('reserved');
    // Its retry (attempt 2 of the same step) may not reuse the hold; the first becomes ambiguous.
    const retry = await asWorker<{ r: { outcome: string } }>(
      run.id,
      `SELECT auth.model_spend_reserve('900:2:1', '900', 2, $1, NULL, 0, 1000, 100, 4096, NULL, false) AS r`,
      [R.hang],
    );
    expect(retry.r.outcome).toBe('reserved');
    await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    const done = await finished(run.id);
    expect(done.state).toBe('cancelled');
    // The run's end closed every open hold: nothing is released without proof it was unsent.
    const rows = await reservations(pr);
    expect(rows.every((x) => x.state === 'ambiguous')).toBe(true);
    expect(rows.find((x) => x.attempt_key.endsWith(':900:1:1'))).toBeDefined();
    const held = rows.reduce((n, x) => n + Number(x.reserved_micros), 0);
    expect(held).toBeGreaterThanOrEqual(2 * RESERVATION);

    // Activation: this month has paid calls of unknown cost, so a new limit binds next month.
    const set = await setLimit(pr, 1_000_000);
    const now = new Date();
    const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 7);
    expect(set).toMatchObject({
      limitMicros: 1_000_000,
      effectiveMonth: next,
      activeThisMonth: false,
      availableMicros: null,
      heldMicros: held,
      deferral: { code: 'spend_history_unresolved' },
    });
    expect(set.deferral?.message).toMatch(/whose cost is unknown/);
    expect(set).toEqual(await limit(pr, alice));
    const usageNow = MonthlyUsage.parse(
      (await alice.get(`/v1/tenants/${h['X-Tenant-Id']}/usage`, h).expect(200)).body,
    );
    expect(usageNow.items.find((i) => i.projectId === pr)).toMatchObject({
      hardLimitMicros: null,
      pendingHardLimit: { limitMicros: 1_000_000, effectiveMonth: next },
      ledgerHeldMicros: held,
    });
    // Not binding yet: a paid run this month is admitted and calls the provider.
    const before = calls.paid ?? 0;
    const ok = await finished((await start(pr, await agent('after-crash', [R.paid]))).id);
    expect(ok.outcome).toBe('completed_unverified');
    expect((calls.paid ?? 0) - before).toBe(1);
  });

  it('charges the UTC month of authorization; a late settlement stays in its month', async () => {
    const pr = await project('rollover');
    const a = await agent('rollover', [R.paid]);
    const first = await finished((await start(pr, a)).id);
    // Arrange (superuser, triggers off): last month is fully used, with one hold of that month
    // still open for this run.
    const prev = (
      await db.su.query<{ m: string }>(
        `SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date::text AS m`,
      )
    ).rows[0]!.m;
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, settled_micros, held_micros, calls)
       VALUES ($1, $2, $3, $4::date, 5000, 4096, 2)`,
      [h['X-Tenant-Id'], p.company, pr, prev],
    );
    await db.su.query(
      `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
         agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
         prompt_token_bound, output_token_bound, reserved_micros, created_at)
       VALUES ($1, $2, $3, $4::date, 'task_run', $5, $5, $7, '800', 1, $6, 0, 1000, 100, 4096, 4096,
               $4::date + interval '27 days')`,
      [h['X-Tenant-Id'], p.company, pr, prev, first.id, R.paid, `${first.id}:800:1:1`],
    );
    await db.su.query('COMMIT');
    await setLimit(pr, 5_000);
    // Last month's charges do not count against this month.
    const before = calls.paid ?? 0;
    const ok = await finished((await start(pr, a)).id);
    expect(ok.outcome).toBe('completed_unverified');
    expect((calls.paid ?? 0) - before).toBe(1);
    const current = await limit(pr);
    expect(current).toMatchObject({ settledMicros: 20, heldMicros: 0 });
    // The provider's usage for last month's call arrives now: it settles in last month.
    const late = await asWorker<{ r: { outcome: string; settledMicros: number } }>(
      first.id,
      `SELECT auth.model_spend_settle('800:1:1', 30, 7) AS r`,
    );
    expect(late.r).toMatchObject({ outcome: 'settled', settledMicros: 7 });
    const months = await db.su.query<{ m: string; s: string; h: string }>(
      `SELECT to_char(month, 'YYYY-MM') AS m, settled_micros AS s, held_micros AS h
         FROM project_spend_months WHERE project_id = $1 ORDER BY month`,
      [pr],
    );
    expect(months.rows).toEqual([
      { m: prev.slice(0, 7), s: '5007', h: '0' },
      { m: current.month, s: '20', h: '0' },
    ]);
    const usage = MonthlyUsage.parse(
      (await alice.get(`/v1/tenants/${h['X-Tenant-Id']}/usage`, h).expect(200)).body,
    );
    expect(usage.items.find((i) => i.projectId === pr)).toMatchObject({
      hardLimitMicros: 5_000,
      hardLimitVersion: 1,
      ledgerSettledMicros: 20,
      ledgerHeldMicros: 0,
    });
    const last = MonthlyUsage.parse(
      (
        await alice
          .get(`/v1/tenants/${h['X-Tenant-Id']}/usage?month=${prev.slice(0, 7)}`, h)
          .expect(200)
      ).body,
    );
    // The limit was set this month: it does not bind last month.
    expect(last.items.find((i) => i.projectId === pr)).toMatchObject({
      hardLimitMicros: null,
      ledgerSettledMicros: 5007,
    });
  });
});

describe('the ledger is bound to the run', () => {
  it('the worker reads only its own reservations and cannot write the ledger directly', async () => {
    const pr = await project('bound');
    const a = await agent('bound', [R.free]);
    const r1 = await finished((await start(pr, a)).id);
    const r2 = await finished((await start(pr, a)).id);
    const seen = await asWorker<{ n: number }>(
      r1.id,
      `SELECT count(*)::int AS n FROM model_spend_reservations`,
    );
    expect(seen.n).toBe(1);
    await expect(
      asWorker(r2.id, `UPDATE project_spend_months SET held_micros = 0`),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asWorker(
        r2.id,
        `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
           agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
           reserved_micros) VALUES ($1, $2, $3, current_date, 'task_run', $4, $4, 'x', '1', 1, 'r', 0, 0, 0)`,
        [h['X-Tenant-Id'], p.company, pr, r2.id],
      ),
    ).rejects.toThrow(/permission denied/);
    // A finished run can authorize nothing more.
    const late = await asWorker<{ r: { outcome: string } }>(
      r1.id,
      `SELECT auth.model_spend_reserve('7:1:1', '7', 1, $1, NULL, 0, 0, NULL, NULL, NULL, false) AS r`,
      [R.free],
    );
    expect(late.r.outcome).toBe('no_run');
  });
});
