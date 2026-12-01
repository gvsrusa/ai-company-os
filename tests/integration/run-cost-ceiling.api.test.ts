import { startRuntimeApi, type RuntimeApi } from '../support/runtime-api.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  Objective,
  PlanDraft,
  Project,
  ProjectSpendLimit,
  RunPreview,
} from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  UnboundedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * The run's frozen cost budget binds every paid call before it is sent, also on a project
 * without a monthly hard limit (ADR-0088). Real Keycloak users, PostgreSQL with RLS, Temporal,
 * the real worker activities on the run-bound role and the real OpenAI-compatible adapter
 * against a local stand-in that counts every request it receives.
 *
 * Tariff of the paid stand-in endpoints: 0 per 1k prompt tokens and 1000 micro-dollars per 1k
 * completion tokens, so one call reserves exactly its output ceiling (4096 micros) and a
 * settled call costs its completion tokens (10 micros). No project here has a hard limit.
 */
let db: TestDatabase;
let api: RuntimeApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
let standIn: Server;
const calls: Record<string, number> = {};
const unbounded = new UnboundedModel(() => ({ content: 'Scripted answer.' }));
const taskQueue = `test-run-ceiling-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const RESERVATION = 4096;
const R = {
  paid: 'openai-compatible:paid:m',
  hang: 'openai-compatible:hang:m',
  free: 'openai-compatible:free:m',
  overrun: 'openai-compatible:overrun:m',
  unbounded: 'openai-compatible:unbounded:m',
};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const count = (mode: string) => calls[mode] ?? 0;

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
const start = async (projectId: string, agentId: string, who = alice) =>
  AgentRun.parse(
    (await who.post(`/v1/tasks/${await readyTask(projectId)}/runs`, { agentId }, h).expect(202))
      .body,
  );
const finished = (id: string) =>
  waitForRun(
    alice,
    h['X-Tenant-Id']!,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    60_000,
  ).then((r) => AgentRun.parse(r));

/** The company's per-run cost budget; runs and plan drafts freeze it when they start. */
async function setBudget(maxCostMicros: number) {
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
        maxCostMicros,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}

const reservations = async (projectId: string) =>
  (
    await db.su.query<{
      attempt_key: string;
      state: string;
      reserved_micros: string;
      settled_micros: string | null;
      exceeded_bound: boolean;
      route: string;
      run_kind: string;
      month: string;
    }>(
      `SELECT attempt_key, state, reserved_micros::text, settled_micros::text, exceeded_bound, route,
              run_kind, to_char(month, 'YYYY-MM') AS month
         FROM model_spend_reservations WHERE project_id = $1 ORDER BY created_at, attempt_key`,
      [projectId],
    )
  ).rows;

/** The run-bound worker role with the given run in scope (and the ledger capability). */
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
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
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
const reserveSql = (key: string, step: string, outputBound: number) =>
  `SELECT auth.model_spend_reserve('${key}', '${step}', 1, $1, NULL, 0, 1000, 100, ${outputBound}, NULL, false) AS r,
          pg_backend_pid() AS pid`;

async function until(f: () => Promise<boolean>, what: string, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}
const blockedBy = async (pid: number) =>
  (
    await db.su.query<{ blocked: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                       WHERE usename = 'aicos_worker' AND $1 = ANY(pg_blocking_pids(pid))) AS blocked`,
      [pid],
    )
  ).rows[0]!.blocked;

/** A queued run on an unpolled queue: the test makes its reservations itself. */
async function withQueuedRun(
  projectId: string,
  routes: string[],
  f: (runId: string) => Promise<void>,
) {
  const manualApi = await startRuntimeApi(db, { taskQueue: `manual-ceiling-${randomUUID()}` });
  let runId: string | undefined;
  try {
    const run = await start(
      projectId,
      await agent(`manual-${randomUUID().slice(0, 8)}`, routes),
      await manualApi.as('alice@alpha.test'),
    );
    runId = run.id;
    await f(run.id);
  } finally {
    if (runId)
      await manualApi.temporal.workflow
        .getHandle(`agent-run-${runId}`)
        .terminate('test cleanup')
        .catch(() => undefined);
    await manualApi.close();
  }
}

async function plannerDraft(projectId: string, plannerId: string) {
  const objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: `Objective ${projectId}` }, h)
        .expect(201)
    ).body,
  );
  const proj = Project.parse((await alice.get(`/v1/projects/${projectId}`, h).expect(200)).body);
  await alice
    .patch(`/v1/projects/${projectId}`, { objectiveId: objective.id }, ifm(proj.version))
    .expect(200);
  const created = PlanDraft.parse(
    (
      await alice
        .post(`/v1/objectives/${objective.id}/plan-drafts`, { projectId, agentId: plannerId }, h)
        .expect(201)
    ).body,
  );
  let d = created;
  await until(
    async () => {
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${created.id}`, h).expect(200)).body);
      return d.status !== 'draft' && d.status !== 'generating';
    },
    'the plan draft',
    60_000,
  );
  return d;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRuntimeApi(db, { taskQueue });
  // TEST-ONLY: `unbounded` is a paid endpoint served by a scripted model that cannot bound its
  // usage; every other route uses the production registry (real adapter, local stand-in).
  worker = await startTestWorker(
    db,
    taskQueue,
    (route, ctx) => (route === R.unbounded ? unbounded : registry(route, ctx)),
    { modelTimeoutMs: 2_500 },
  );
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'run-ceiling-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };

  // /<mode>/v1/chat/completions, counted per mode on arrival.
  standIn = createServer((req, res) => {
    const mode = req.url?.split('/')[1] ?? '';
    calls[mode] = (calls[mode] ?? 0) + 1;
    req.resume();
    req.on('end', () => {
      const answer = (completion: number) => {
        if (res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${randomUUID()}`,
            choices: [{ message: { content: 'Done.' } }],
            usage: { prompt_tokens: 30, completion_tokens: completion },
          }),
        );
      };
      if (mode === 'hang') setTimeout(() => answer(10), 30_000);
      // A provider that ignores max_tokens: 5000 completion tokens against a 4096 bound.
      else if (mode === 'overrun') answer(5000);
      else answer(10);
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const [alias, completion] of [
    ['paid', 1000],
    ['hang', 1000],
    ['free', 0],
    ['overrun', 1000],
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
  await setBudget(1_000_000);
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

describe('the run budget binds before sending on an uncapped project', () => {
  it('an exact fit is sent; one micro-dollar over is refused with zero requests', async () => {
    const pr = await project('ceiling-exact');
    expect(
      ProjectSpendLimit.parse((await alice.get(`/v1/projects/${pr}/spend-limit`, h)).body),
    ).toMatchObject({ limitMicros: null, activeThisMonth: false });
    const a = await agent('exact', [R.paid]);

    await setBudget(RESERVATION);
    let before = count('paid');
    const ok = await finished((await start(pr, a)).id);
    expect(ok.limits.maxCostMicros).toBe(RESERVATION);
    expect(ok.outcome).toBe('completed_unverified');
    expect(count('paid') - before).toBe(1);
    expect(ok.usage.costMicros).toBe(10);

    await setBudget(RESERVATION - 1);
    before = count('paid');
    const over = await finished((await start(pr, a)).id);
    expect(over.limits.maxCostMicros).toBe(RESERVATION - 1);
    expect(over.outcome).toBe('budget_exhausted');
    expect(over.failureReason).toMatch(/left of this run's cost budget/);
    expect(over.failureReason).toMatch(/no call was made/);
    expect(count('paid') - before).toBe(0);
    expect(over.usage.costMicros).toBe(0);
    // Only the admitted call is on the ledger; the refusal left nothing behind.
    expect(
      (await reservations(pr)).map((x) => [x.state, x.reserved_micros, x.settled_micros]),
    ).toEqual([['settled', String(RESERVATION), '10']]);
    await setBudget(1_000_000);
  });

  it('two attempts of one run race for its last allowance: one is admitted', async () => {
    const pr = await project('ceiling-race');
    await setBudget(RESERVATION);
    try {
      await withQueuedRun(pr, [R.paid], async (runId) => {
        const second = Promise.withResolvers<boolean>();
        let secondDone = false;
        const racing = second.promise.then(() =>
          asWorker<{ r: { outcome: string } }>(runId, reserveSql('2:1:1', '2', RESERVATION), [
            R.paid,
          ]).finally(() => {
            secondDone = true;
          }),
        );
        const first = asWorker<{ r: { outcome: string }; pid: number }>(
          runId,
          reserveSql('1:1:1', '1', RESERVATION),
          [R.paid],
          async ({ pid }) => {
            second.resolve(true);
            // Keep the first uncommitted until the second waits on it (or wrongly finishes).
            await until(async () => secondDone || (await blockedBy(pid)), 'the competing attempt');
          },
        );
        const [a, b] = await Promise.all([first, racing]);
        expect(a.r.outcome).toBe('reserved');
        expect(b.r).toMatchObject({
          outcome: 'run_budget_exceeded',
          binding: 'run',
          runUsedMicros: RESERVATION,
          runMaxMicros: RESERVATION,
          limitMicros: null,
        });
        expect((await reservations(pr)).map((x) => x.state)).toEqual(['held']);
      });
    } finally {
      await setBudget(1_000_000);
    }
  });

  it('counts the run across midnight, charges the call to its own month, and serializes the run', async () => {
    const pr = await project('ceiling-midnight');
    await setBudget(2 * RESERVATION);
    try {
      await withQueuedRun(pr, [R.paid], async (runId) => {
        // Arrange (superuser, triggers off): a hold of this run authorized just before the UTC
        // month ended, still open.
        const prev = (
          await db.su.query<{ m: string }>(
            `SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month')::date::text AS m`,
          )
        ).rows[0]!.m;
        await db.su.query('BEGIN');
        await db.su.query(`SET LOCAL session_replication_role = replica`);
        await db.su.query(
          `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, held_micros, calls)
           VALUES ($1, $2, $3, $4::date, $5, 1)`,
          [h['X-Tenant-Id'], p.company, pr, prev, RESERVATION],
        );
        await db.su.query(
          `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
             agent_run_id, attempt_key, step, attempt, route, prompt_per_1k_micros, completion_per_1k_micros,
             prompt_token_bound, output_token_bound, reserved_micros, created_at)
           VALUES ($1, $2, $3, $4::date, 'task_run', $5, $5, $7, '1', 1, $6, 0, 1000, 100, $8, $8,
                   $4::date + interval '1 month' - interval '1 second')`,
          [h['X-Tenant-Id'], p.company, pr, prev, runId, R.paid, `${runId}:1:1:1`, RESERVATION],
        );
        await db.su.query('COMMIT');

        // Another reservation of the same run waits for the run lock, whatever its month.
        const lock = new pg.Client({ connectionString: pgUrl('postgres', db.name) });
        await lock.connect();
        let fits!: { r: Record<string, unknown> };
        try {
          await lock.query('BEGIN');
          await lock.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
            `model-spend-run:${runId}`,
          ]);
          let done = false;
          const pending = asWorker<{ r: Record<string, unknown>; pid: number }>(
            runId,
            reserveSql('2:1:1', '2', RESERVATION),
            [R.paid],
          ).finally(() => {
            done = true;
          });
          await until(
            async () =>
              (
                await db.su.query<{ n: number }>(
                  `SELECT count(*)::int AS n FROM pg_stat_activity
                    WHERE usename = 'aicos_worker' AND wait_event_type = 'Lock'
                      AND wait_event = 'advisory'`,
                )
              ).rows[0]!.n > 0,
            'the reservation to wait on the run lock',
          );
          expect(done).toBe(false);
          await lock.query('COMMIT');
          fits = await pending;
        } finally {
          await lock.end();
        }
        // Last month's open hold counts against the run: exactly the rest fits this month.
        expect(fits.r).toMatchObject({
          outcome: 'reserved',
          runUsedMicros: RESERVATION,
          runMaxMicros: 2 * RESERVATION,
        });
        const over = await asWorker<{ r: Record<string, unknown> }>(
          runId,
          reserveSql('3:1:1', '3', 1),
          [R.paid],
        );
        expect(over.r).toMatchObject({
          outcome: 'run_budget_exceeded',
          reservedMicros: 1,
          runUsedMicros: 2 * RESERVATION,
        });
        const rows = await reservations(pr);
        const now = new Date().toISOString().slice(0, 7);
        expect(rows.map((x) => [x.month, x.state, x.reserved_micros])).toEqual([
          [prev.slice(0, 7), 'held', String(RESERVATION)],
          [now, 'held', String(RESERVATION)],
        ]);
        const months = await db.su.query<{ m: string; h: string }>(
          `SELECT to_char(month, 'YYYY-MM') AS m, held_micros::text AS h
             FROM project_spend_months WHERE project_id = $1 ORDER BY month`,
          [pr],
        );
        expect(months.rows).toEqual([
          { m: prev.slice(0, 7), h: String(RESERVATION) },
          { m: now, h: String(RESERVATION) },
        ]);
      });
    } finally {
      await setBudget(1_000_000);
    }
  });

  it('an ambiguous paid attempt counts in full: its fallback must fit what is left', async () => {
    const pr = await project('ceiling-fallback');
    const a = await agent('ceiling-fallback', [R.hang, R.paid]);
    await setBudget(2 * RESERVATION - 1);
    let before = { hang: count('hang'), paid: count('paid') };
    const refused = await finished((await start(pr, a)).id);
    expect(refused.outcome).toBe('budget_exhausted');
    expect(refused.failureReason).toMatch(/left of this run's cost budget/);
    expect({ hang: count('hang') - before.hang, paid: count('paid') - before.paid }).toEqual({
      hang: 1,
      paid: 0,
    });
    expect((await reservations(pr)).map((x) => [x.route, x.state, x.reserved_micros])).toEqual([
      [R.hang, 'ambiguous', String(RESERVATION)],
    ]);

    await setBudget(2 * RESERVATION);
    before = { hang: count('hang'), paid: count('paid') };
    const ok = await finished((await start(pr, a)).id);
    expect(ok.outcome).toBe('completed_unverified');
    expect({ hang: count('hang') - before.hang, paid: count('paid') - before.paid }).toEqual({
      hang: 1,
      paid: 1,
    });
    await setBudget(1_000_000);
  });

  it('planning: the frozen planning budget refuses an over-bound call before any request', async () => {
    const planner = await agent('ceiling-planner', [R.paid]);
    await setBudget(RESERVATION - 1);
    let before = count('paid');
    const pr = await project('ceiling-plan-over');
    const over = await plannerDraft(pr, planner);
    expect(over.status).toBe('failed');
    expect(over.failureReason).toMatch(/left of this run's cost budget/);
    expect(count('paid') - before).toBe(0);
    expect(await reservations(pr)).toEqual([]);

    await setBudget(RESERVATION);
    before = count('paid');
    const pr2 = await project('ceiling-plan-fit');
    const fit = await plannerDraft(pr2, planner);
    // "Done." is not a plan, but the call was admitted, sent once and metered.
    expect(count('paid') - before).toBe(1);
    expect(fit.status).toBe('failed');
    expect((await reservations(pr2)).map((x) => [x.run_kind, x.state, x.reserved_micros])).toEqual([
      ['planning_run', 'settled', String(RESERVATION)],
    ]);
    await setBudget(1_000_000);
  });
});

describe('what cannot be bounded is refused; free routes stay usable', () => {
  it('refuses a paid route whose usage cannot be bounded, before calling it', async () => {
    const pr = await project('ceiling-unbounded');
    const before = unbounded.calls;
    const run = await finished((await start(pr, await agent('ceiling-unb', [R.unbounded]))).id);
    expect(run.outcome).toBe('failed');
    expect(run.failureReason).toMatch(/model_cost_unbounded/);
    expect(run.failureReason).toMatch(/run's cost budget cannot be enforced/);
    expect(unbounded.calls - before).toBe(0);
    expect(await reservations(pr)).toEqual([]);
  });

  it('a free route runs even with a zero budget', async () => {
    const pr = await project('ceiling-free');
    await setBudget(0);
    try {
      const before = count('free');
      const run = await finished((await start(pr, await agent('ceiling-free', [R.free]))).id);
      expect(run.limits.maxCostMicros).toBe(0);
      expect(run.outcome).toBe('completed_unverified');
      expect(count('free') - before).toBe(1);
      expect((await reservations(pr)).map((x) => [x.state, x.reserved_micros])).toEqual([
        ['settled', '0'],
      ]);
    } finally {
      await setBudget(1_000_000);
    }
  });

  it('a paid private-pool employee is refused before dispatch, with the reason', async () => {
    const pr = await project('ceiling-pool');
    const poolId = (
      await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Laptop' }, h).expect(201)
    ).body.id as string;
    const paidOnPool = await agent('ceiling-pool-paid', [R.paid], poolId);
    const freeOnPool = await agent('ceiling-pool-free', [R.free], poolId);
    const taskId = await readyTask(pr);
    const pv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${paidOnPool}`, h).expect(200))
        .body,
    );
    expect(pv.ready).toBe(false);
    expect(pv.reasons.find((x) => x.code === 'pool_paid_route_unbounded')).toMatchObject({
      blocking: true,
      message: expect.stringMatching(/cannot be bounded in advance/),
    });
    const r = await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: paidOnPool }, h).expect(409);
    expect(r.body.code).toBe('model_cost_unbounded');
    const fv = RunPreview.parse(
      (await alice.get(`/v1/tasks/${taskId}/run-preview?agentId=${freeOnPool}`, h)).body,
    );
    expect(fv.reasons.map((x) => x.code)).not.toContain('pool_paid_route_unbounded');
    expect(await reservations(pr)).toEqual([]);
  });

  it('a provider that exceeds its declared bound is charged in full and its tariff disabled', async () => {
    const pr = await project('ceiling-overrun');
    const a = await agent('ceiling-overrun', [R.overrun]);
    let before = count('overrun');
    const run = await finished((await start(pr, a)).id);
    expect(count('overrun') - before).toBe(1);
    // Usage above the bound is recorded in full, not capped at the reservation.
    expect(run.usage.costMicros).toBe(5000);
    expect(
      (await reservations(pr)).map((x) => [
        x.state,
        x.reserved_micros,
        x.settled_micros,
        x.exceeded_bound,
      ]),
    ).toEqual([['settled', String(RESERVATION), '5000', true]]);
    // The next budgeted call at that tariff is refused before sending.
    before = count('overrun');
    const next = await finished((await start(pr, a)).id);
    expect(next.outcome).toBe('failed');
    expect(next.failureReason).toMatch(/disabled for budgeted work/);
    expect(count('overrun') - before).toBe(0);
  });
});
