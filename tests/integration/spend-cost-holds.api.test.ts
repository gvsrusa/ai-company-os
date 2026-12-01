import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DeliveryCost,
  InvitationCreated,
  OutstandingHoldPage,
  SpendReconciliation,
  SpendReconciliationPreview,
  Task,
} from '@aicos/contracts';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Reconciled charges in cost per accepted task, and outstanding holds of earlier months
 * (ADR-0090). Real PostgreSQL with RLS and real Keycloak users; reconciliation reads the
 * provider's usage record from a local stand-in through the real OpenAI-compatible adapter. What
 * only a worker produces (runs on a route, ledger reservations in given states and months, task
 * acceptances at given times) is arranged directly, as these reads only read those records; the
 * ledger's balances are kept consistent with the arranged reservations. Settlements go through
 * the real ledger functions (the operator API, and the run-bound worker role for late evidence).
 *
 * Tariff of the `stored` route: 0 per 1k prompt tokens, 1000 micro-dollars per 1k completion
 * tokens; a hold is 4096 and a retained answer of 10 completion tokens costs 10.
 */
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agent: string;
let aliceId: string;
let ev: number;
let cur: string;
let prev: string;
let standIn: Server;
const HOLD = 4096;
const STORED = 'openai-compatible:stored:m';
const PAID = 'openai-compatible:paid:m';
const retained = new Map<string, { model: string; prompt: number; completion: number }>();
let step = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function project(slug: string) {
  return (
    await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
}
async function task(projectId: string) {
  return Task.parse(
    (
      await alice
        .post(`/v1/projects/${projectId}/tasks`, { title: `Task ${randomUUID().slice(0, 8)}` }, h)
        .expect(201)
    ).body,
  ).id;
}
/** Accepts a task at `at` (SQL timestamptz expression): in review, then the reviewer's transition. */
async function acceptAt(taskId: string, at = 'now()') {
  for (const s of ['ready', 'running', 'in_review', 'accepted'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id, created_at)
     VALUES ($1,$2,$3,'in_review','accepted','human',$4,'meets the criteria',$5,${at})`,
    [tenant, p.company, taskId, aliceId, randomUUID()],
  );
}
/** A finished run of the task on a route, created at `at` (SQL), with its recorded summary. */
async function run(
  taskId: string,
  projectId: string,
  o: { route: 'ledger' | 'legacy'; cost?: number; state?: string; at?: string },
) {
  const usage = {
    steps: 1,
    toolCalls: 0,
    promptTokens: 10,
    completionTokens: 5,
    ...(o.cost === undefined ? {} : { costMicros: o.cost }),
  };
  const r = await db.su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, created_at, state, ended_at, outcome, execution_route)
     VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}','{}',$8,$9,${o.at ?? "now() - interval '5 minutes'"},$10,now(),$11,$12) RETURNING id`,
    [
      tenant,
      p.company,
      projectId,
      taskId,
      agent,
      `sha256:${'a'.repeat(64)}`,
      `wf-${randomUUID()}`,
      aliceId,
      JSON.stringify(usage),
      o.state ?? 'succeeded',
      o.state === 'failed' ? 'failed' : 'completed_unverified',
      o.route,
    ],
  );
  return r.rows[0]!.id;
}

interface Call {
  state: 'held' | 'ambiguous' | 'settled' | 'released';
  route?: string;
  month?: string;
  reserved?: number;
  settled?: number;
  rid?: string | null;
  free?: boolean;
  unbounded?: boolean;
  at?: string;
}
/**
 * Arranges one physical call of a run in the ledger, as the worker would leave it, and moves the
 * month's balance with it (held: +reserved held; settled: +settled).
 */
async function call(runId: string, projectId: string, c: Call) {
  const id = randomUUID();
  const s = `c${++step}`;
  const month = `${c.month ?? cur}-01`;
  const reserved = c.reserved ?? (c.free || c.unbounded ? 0 : HOLD);
  const settled = c.state === 'settled' ? (c.settled ?? 0) : null;
  await db.su.query('BEGIN');
  await db.su.query(`SET LOCAL session_replication_role = replica`);
  await db.su.query(
    `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, settled_micros, held_micros, calls)
     VALUES ($1,$2,$3,$4::date,$5,$6,1)
     ON CONFLICT (tenant_id, project_id, month) DO UPDATE
       SET settled_micros = project_spend_months.settled_micros + EXCLUDED.settled_micros,
           held_micros = project_spend_months.held_micros + EXCLUDED.held_micros,
           calls = project_spend_months.calls + 1`,
    [
      tenant,
      p.company,
      projectId,
      month,
      settled ?? 0,
      c.state === 'held' || c.state === 'ambiguous' ? reserved : 0,
    ],
  );
  await db.su.query(
    `INSERT INTO model_spend_reservations (id, tenant_id, company_id, project_id, month, run_kind, run_id,
       agent_run_id, attempt_key, step, attempt, route, endpoint_version, prompt_per_1k_micros,
       completion_per_1k_micros, prompt_token_bound, output_token_bound, reserved_micros, state,
       prompt_tokens, completion_tokens, settled_micros, resolved_at, note, provider_response_id, created_at)
     VALUES ($1,$2,$3,$4,$5::date,'task_run',$6,$6,$7,$8,1,$9,$10,0,$11,$12,$13,$14,$15,
             $16,$17,$18,CASE WHEN $15 = 'held' THEN NULL ELSE now() END,
             CASE WHEN $15 = 'ambiguous' THEN 'arranged: may have been billed' END,$19,
             ${c.at ?? "now() - interval '4 minutes'"})`,
    [
      id,
      tenant,
      p.company,
      projectId,
      month,
      runId,
      `${runId}:${s}:1:1`,
      s,
      c.route ?? STORED,
      ev,
      c.free ? 0 : 1000,
      c.unbounded ? null : 100,
      c.unbounded ? null : 4096,
      reserved,
      c.state,
      c.state === 'settled' ? 30 : null,
      c.state === 'settled' ? 10 : null,
      settled,
      c.rid ?? null,
    ],
  );
  await db.su.query('COMMIT');
  return id;
}
/** A response id the stand-in provider retained: 30 prompt and 10 completion tokens (10 micros). */
function receipt() {
  const rid = `chatcmpl-${randomUUID()}`;
  retained.set(rid, { model: 'm-2024-08-06', prompt: 30, completion: 10 });
  return rid;
}

const delivery = async (projectId: string, month = cur, who = alice) => {
  const path = `/v1/tenants/${tenant}/delivery-cost?month=${month}&projectId=${projectId}`;
  const nativeUser = who === alice ? rustAlice : client(native.publicUrl, 'dave@alpha.test');
  const [reference, result] = await Promise.all(
    [who, nativeUser].map((user) => user.get(path).expect(200)),
  );
  expect({ ...result.body, generatedAt: null }).toEqual({ ...reference.body, generatedAt: null });
  return DeliveryCost.parse(result.body);
};
const holdPath = (projectId: string, reservationId: string) =>
  `/v1/projects/${projectId}/spend-limit/holds/${reservationId}/reconciliation`;
const reconcile = (projectId: string, reservationId: string, rid: string) =>
  alice.post(holdPath(projectId, reservationId), { providerResponseId: rid }, h);
const outstanding = async (projectId: string, query = '', who = alice) => {
  const path = `/v1/projects/${projectId}/spend-limit/holds?${query}`;
  const nativeUser = who === alice ? rustAlice : client(native.publicUrl, 'dave@alpha.test');
  const [reference, result] = await Promise.all(
    [who, nativeUser].map((user) => user.get(path, h).expect(200)),
  );
  expect(result.text).toBe(reference.text);
  expect(result.headers.etag).toBe(reference.headers.etag);
  return OutstandingHoldPage.parse(result.body);
};
const heads = async (projectId: string) =>
  Object.fromEntries(
    (
      await db.su.query<{ m: string; s: string; h: string }>(
        `SELECT to_char(month, 'YYYY-MM') AS m, settled_micros::text AS s, held_micros::text AS h
           FROM project_spend_months WHERE project_id = $1`,
        [projectId],
      )
    ).rows.map((r) => [r.m, { settled: Number(r.s), held: Number(r.h) }]),
  );
/** Every ledger row of the tenant, for asserting that a read changed nothing. */
const ledger = async () => {
  const q = async (t: string, order: string) =>
    (await db.su.query(`SELECT * FROM ${t} WHERE tenant_id = $1 ORDER BY ${order}`, [tenant])).rows;
  return JSON.stringify([
    await q('model_spend_reservations', 'id'),
    await q('project_spend_months', 'project_id, month'),
    await q('model_spend_reconciliations', 'id'),
  ]);
};
const attemptOf = (d: Awaited<ReturnType<typeof delivery>>, taskId: string, runId: string) =>
  d.drillDown!.tasks.find((t) => t.taskId === taskId)!.attempts.find((a) => a.id === runId)!;
const itemOf = (d: Awaited<ReturnType<typeof delivery>>, projectId: string) =>
  d.items.find((i) => i.projectId === projectId)!;
/** The run-bound worker role with the run in scope (and the ledger capability). */
async function asWorker<T>(runId: string, text: string, args: unknown[] = []): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
      [tenant, runId],
    );
    const r = await c.query(text, args);
    await c.query('COMMIT');
    return r.rows[0] as T;
  } finally {
    await c.end();
  }
}
const lateWorkerSettle = (runId: string, reservationId: string) =>
  db.su
    .query<{ k: string }>(`SELECT attempt_key AS k FROM model_spend_reservations WHERE id = $1`, [
      reservationId,
    ])
    .then((r) =>
      asWorker<{ r: { outcome: string } }>(
        runId,
        `SELECT auth.model_spend_settle($1, 30, 10) AS r`,
        [r.rows[0]!.k.slice(runId.length + 1)],
      ),
    );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cost-holds');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  bh = { 'X-Tenant-Id': await createTenant(bob, 'cost-holds-other') };
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  agent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, aliceId],
    )
  ).rows[0]!.id;
  const m = (
    await db.su.query<{ c: string; p: string }>(
      `SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM') AS c,
              to_char(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 month', 'YYYY-MM') AS p`,
    )
  ).rows[0]!;
  cur = m.c;
  prev = m.p;

  standIn = createServer((req, res) => {
    const id = decodeURIComponent((req.url ?? '').split('/')[5] ?? '');
    const rec = retained.get(id);
    res.writeHead(rec ? 200 : 404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify(
        rec
          ? {
              object: 'chat.completion',
              id,
              model: rec.model,
              created: Math.floor(Date.now() / 1000),
              usage: {
                prompt_tokens: rec.prompt,
                completion_tokens: rec.completion,
                total_tokens: rec.prompt + rec.completion,
              },
              choices: [{ index: 0, message: { role: 'assistant', content: 'Done.' } }],
            }
          : { error: { message: 'not found' } },
      ),
    );
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const port = (standIn.address() as AddressInfo).port;
  for (const alias of ['stored', 'paid'])
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias,
          baseUrl: `http://127.0.0.1:${port}/${alias}/v1`,
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 1000,
        },
        h,
      )
      .expect(201);
  ev = (
    await db.su.query<{ v: number }>(
      `SELECT version AS v FROM model_endpoints WHERE company_id = $1 AND alias = 'stored'`,
      [p.company],
    )
  ).rows[0]!.v;
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  standIn?.close();
  await db?.drop();
});

// ------------------------------------------------------------------ item 7
describe('reconciled charges in cost per accepted task', () => {
  it('a settled call and an ambiguous fallback: reconciling adds exactly the settled amount; the task enters the average only when complete; reads change nothing', async () => {
    const pr = await project('cost-fallback');
    const t1 = await task(pr);
    // A failed first attempt with one settled call, then a run whose call succeeded and whose
    // fallback may have been billed. The worker's run summary counted only the settled call.
    const failed = await run(t1, pr, { route: 'ledger', state: 'failed', cost: 7 });
    await call(failed, pr, { state: 'settled', route: PAID, settled: 7 });
    const r = await run(t1, pr, { route: 'ledger', cost: 50 });
    await call(r, pr, { state: 'settled', route: PAID, settled: 50 });
    const rid = receipt();
    const fallback = await call(r, pr, { state: 'ambiguous', rid });
    await acceptAt(t1);

    const before = await ledger();
    let d = await delivery(pr);
    expect(itemOf(d, pr)).toMatchObject({
      accepted: 1,
      fullyPriced: 0,
      knownCostMicros: 57,
      runsWithoutCost: 1,
      unresolvedExposureMicros: HOLD,
      averageCostMicros: null,
    });
    expect(d.drillDown!.tasks[0]).toMatchObject({
      taskId: t1,
      fullyPriced: false,
      knownCostMicros: 57,
      runsWithoutCost: 1,
      unresolvedExposureMicros: HOLD,
    });
    expect(attemptOf(d, t1, failed)).toMatchObject({
      costSource: 'ledger',
      costMicros: 7,
      accounted: true,
      state: 'failed',
    });
    expect(attemptOf(d, t1, r)).toEqual({
      id: r,
      state: 'succeeded',
      createdAt: expect.any(String),
      costSource: 'ledger',
      costMicros: 50,
      accounted: false,
      unresolvedCalls: 1,
      exposureMicros: HOLD,
      exposureUnbounded: false,
      ledgerMonths: [cur],
      corrections: [],
    });
    // Reading the report and the outstanding holds changes nothing in the ledger.
    await outstanding(pr);
    await delivery(pr, cur, dave);
    expect(await ledger()).toBe(before);

    const done = SpendReconciliation.parse((await reconcile(pr, fallback, rid).expect(200)).body);
    expect(done).toMatchObject({ outcome: 'settled', settledMicros: 10, month: cur });
    d = await delivery(pr);
    expect(itemOf(d, pr)).toMatchObject({
      fullyPriced: 1,
      knownCostMicros: 57 + 10,
      runsWithoutCost: 0,
      unresolvedExposureMicros: 0,
      averageCostMicros: 67,
    });
    expect(attemptOf(d, t1, r)).toMatchObject({
      costMicros: 60,
      accounted: true,
      unresolvedCalls: 0,
      exposureMicros: 0,
      corrections: [
        {
          reservationId: fallback,
          month: cur,
          reservedMicros: HOLD,
          settledMicros: 10,
          reconciledAt: done.createdAt,
        },
      ],
    });
    // The run summary was not added to the same calls' settlements.
    expect(d.totals.knownCostMicros).toBe(67);
    const after = await ledger();
    await delivery(pr);
    expect(await ledger()).toBe(after);

    // Replay: the first reconciliation; the charge is counted once.
    const again = SpendReconciliation.parse((await reconcile(pr, fallback, rid).expect(200)).body);
    expect(again.outcome).toBe('already_reconciled');
    expect(itemOf(await delivery(pr), pr).knownCostMicros).toBe(67);
  });

  it('an operator and a late worker settling the same call race: one charge in the report', async () => {
    const pr = await project('cost-race');
    const t1 = await task(pr);
    const r = await run(t1, pr, { route: 'ledger', cost: 0 });
    const rid = receipt();
    const held = await call(r, pr, { state: 'ambiguous', rid });
    await acceptAt(t1);
    const gate = new pg.Client({ connectionString: db.superUrl });
    await gate.connect();
    await gate.query('BEGIN');
    await gate.query(
      `SELECT 1 FROM project_spend_months WHERE project_id = $1 AND month = $2::date FOR UPDATE`,
      [pr, `${cur}-01`],
    );
    const operator = Promise.resolve(reconcile(pr, held, rid));
    const late = lateWorkerSettle(r, held);
    await sleep(1_000);
    await gate.query('COMMIT');
    await gate.end();
    const [op, w] = await Promise.all([operator, late]);
    const operatorWon = op.status === 200;
    if (operatorWon) expect(w.r.outcome).toBe('already_settled');
    else {
      expect(op.status).toBe(409);
      expect(w.r.outcome).toBe('settled');
    }
    // A replay after the race changes nothing either way.
    await reconcile(pr, held, rid).expect(operatorWon ? 200 : 409);
    const d = await delivery(pr);
    expect(itemOf(d, pr)).toMatchObject({
      knownCostMicros: 10,
      fullyPriced: 1,
      averageCostMicros: 10,
      unresolvedExposureMicros: 0,
    });
    expect(attemptOf(d, t1, r).corrections).toHaveLength(operatorWon ? 1 : 0);
    expect(await heads(pr)).toEqual({ [cur]: { settled: 10, held: 0 } });
  });

  it('historical runs use their summary, partly covered runs are never double counted or fully priced', async () => {
    const pr = await project('cost-history');
    // Before the ledger: the recorded summary, fully priced.
    const t1 = await task(pr);
    const old = await run(t1, pr, { route: 'legacy', cost: 300 });
    await acceptAt(t1);
    // Outside the ledger but partly reserved in it: the summary already includes the settled
    // call (50); an ambiguous call may have been billed.
    const t2 = await task(pr);
    const part = await run(t2, pr, { route: 'legacy', cost: 50 });
    await call(part, pr, { state: 'settled', route: PAID, settled: 50 });
    await call(part, pr, { state: 'ambiguous' });
    await acceptAt(t2);
    // Partly reserved, with a ledger charge above the summary: the larger lower bound.
    const t3 = await task(pr);
    const part2 = await run(t3, pr, { route: 'legacy', cost: 20 });
    await call(part2, pr, { state: 'settled', route: PAID, settled: 80 });
    await acceptAt(t3);
    // A ledger run with a paid call in flight that had no upper bound, and an earlier run
    // without a cost figure.
    const t4 = await task(pr);
    const nofig = await run(t4, pr, { route: 'legacy', at: "now() - interval '9 minutes'" });
    const inflight = await run(t4, pr, { route: 'ledger', cost: 0 });
    await call(inflight, pr, { state: 'held', unbounded: true });
    await acceptAt(t4);
    // A ledger run that made only a free call left ambiguous (it costs nothing), and one that
    // failed before any call: both accounted for at zero.
    const t5 = await task(pr);
    const free = await run(t5, pr, { route: 'ledger', state: 'failed', cost: 0 });
    await call(free, pr, { state: 'ambiguous', free: true });
    const none = await run(t5, pr, { route: 'ledger' });
    await acceptAt(t5);

    const d = await delivery(pr);
    expect(itemOf(d, pr)).toEqual({
      companyId: p.company,
      companyName: 'Acme',
      projectId: pr,
      projectName: 'cost-history',
      accepted: 5,
      fullyPriced: 2,
      withoutRuns: 0,
      knownCostMicros: 300 + 50 + 80 + 0 + 0,
      runsWithoutCost: 4,
      unresolvedExposureMicros: HOLD,
      averageCostMicros: 150,
    });
    expect(attemptOf(d, t1, old)).toMatchObject({
      costSource: 'run_summary',
      costMicros: 300,
      accounted: true,
      ledgerMonths: [],
    });
    expect(attemptOf(d, t2, part)).toMatchObject({
      costSource: 'partial',
      costMicros: 50,
      accounted: false,
      unresolvedCalls: 1,
      exposureMicros: HOLD,
      ledgerMonths: [cur],
    });
    expect(attemptOf(d, t3, part2)).toMatchObject({
      costSource: 'partial',
      costMicros: 80,
      accounted: false,
      unresolvedCalls: 0,
    });
    expect(attemptOf(d, t4, nofig)).toMatchObject({
      costSource: 'run_summary',
      costMicros: null,
      accounted: false,
    });
    expect(attemptOf(d, t4, inflight)).toMatchObject({
      costSource: 'ledger',
      costMicros: 0,
      accounted: false,
      unresolvedCalls: 1,
      exposureMicros: 0,
      exposureUnbounded: true,
    });
    expect(attemptOf(d, t5, free)).toMatchObject({ accounted: true, unresolvedCalls: 0 });
    expect(attemptOf(d, t5, none)).toMatchObject({
      costSource: 'ledger',
      costMicros: 0,
      accounted: true,
      ledgerMonths: [],
    });
  });

  it('a cross-month acceptance keeps its acceptance month; the late correction lands in the call’s original month', async () => {
    const pr = await project('cost-cross');
    const t1 = await task(pr);
    const at = `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '20 days'`;
    const r = await run(t1, pr, { route: 'ledger', cost: 0, at });
    const rid = receipt();
    const held = await call(r, pr, { state: 'ambiguous', rid, month: prev, at });
    await acceptAt(t1);
    expect((await delivery(pr, prev)).items.find((i) => i.projectId === pr)).toBeUndefined();
    let d = await delivery(pr);
    expect(attemptOf(d, t1, r)).toMatchObject({ ledgerMonths: [prev], accounted: false });
    // The older hold is found among the outstanding holds, in its own month.
    const listed = await outstanding(pr);
    expect(listed.items.map((x) => [x.reservationId, x.month, x.receipt])).toEqual([
      [held, prev, 'available'],
    ]);
    expect(listed.balances).toEqual([
      { month: prev, settledMicros: 0, heldMicros: HOLD, current: false },
      { month: cur, settledMicros: 0, heldMicros: 0, current: true },
    ]);
    await call(r, pr, { state: 'settled', route: PAID, settled: 5 }); // a current-month charge
    const beforeHeads = await heads(pr);
    expect(beforeHeads[cur]).toEqual({ settled: 5, held: 0 });

    const done = SpendReconciliation.parse((await reconcile(pr, held, rid).expect(200)).body);
    expect(done.month).toBe(prev);
    await reconcile(pr, held, rid).expect(200); // replay
    const afterHeads = await heads(pr);
    expect(afterHeads[prev]).toEqual({ settled: 10, held: 0 });
    expect(afterHeads[cur]).toEqual(beforeHeads[cur]);
    expect((await outstanding(pr)).items).toEqual([]);
    d = await delivery(pr);
    expect(d.month).toBe(cur);
    expect(itemOf(d, pr)).toMatchObject({ accepted: 1, knownCostMicros: 15, fullyPriced: 1 });
    expect(attemptOf(d, t1, r)).toMatchObject({
      ledgerMonths: [prev, cur],
      corrections: [{ reservationId: held, month: prev, settledMicros: 10 }],
    });
  });

  it('members read the report; another tenant cannot drill into this one', async () => {
    const pr = await project('cost-access');
    const d = await delivery(pr, cur, dave);
    expect(d.drillDown?.projectId).toBe(pr);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/tenants/${tenant}/delivery-cost?projectId=${pr}`)
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/tenants/${bh['X-Tenant-Id']}/delivery-cost?projectId=${pr}`)
      .expect(404);
  });
});

// ------------------------------------------------------------------ item 9
describe('outstanding holds of earlier months', () => {
  it('pages more than 100 holds across two months, equal timestamps included, without omissions or duplicates', async () => {
    const pr = await project('holds-many');
    const t1 = await task(pr);
    const r = await run(t1, pr, { route: 'ledger', state: 'failed' });
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `INSERT INTO project_spend_months (tenant_id, company_id, project_id, month, settled_micros, held_micros, calls)
       VALUES ($1,$2,$3,$4::date,0,7000,80), ($1,$2,$3,$5::date,0,12000,70)`,
      [tenant, p.company, pr, `${prev}-01`, `${cur}-01`],
    );
    // 70 ambiguous holds last month in groups of 5 sharing one timestamp, 60 held this month in
    // groups of 4, and settled, released and zero-amount rows that are not outstanding.
    await db.su.query(
      `INSERT INTO model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
         agent_run_id, attempt_key, step, attempt, route, endpoint_version, prompt_per_1k_micros,
         completion_per_1k_micros, prompt_token_bound, output_token_bound, reserved_micros, state,
         settled_micros, prompt_tokens, completion_tokens, resolved_at, note, created_at)
       SELECT $1, $2, $3, k.month, 'task_run', $4::uuid, $4::uuid, $4::text || ':' || k.step || ':1:1', k.step, 1, $5, $6, 0, 1000,
              CASE WHEN k.amount > 0 THEN 100 END, CASE WHEN k.amount > 0 THEN 4096 END, k.amount, k.state,
              CASE WHEN k.state = 'settled' THEN 3 END, CASE WHEN k.state = 'settled' THEN 1 END,
              CASE WHEN k.state = 'settled' THEN 1 END,
              CASE WHEN k.state = 'held' THEN NULL ELSE now() END, 'arranged', k.at
         FROM (
           SELECT 'p' || i AS step, $7::date AS month, 'ambiguous' AS state, 100 AS amount,
                  $7::date + interval '3 days' + (i / 5) * interval '1 second' AS at
             FROM generate_series(1, 70) i
           UNION ALL
           SELECT 'q' || i, $8::date, 'held', 200,
                  date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' + (i / 4) * interval '1 millisecond'
             FROM generate_series(1, 60) i
           UNION ALL
           SELECT 'x' || i, $7::date, (ARRAY['settled','released','ambiguous'])[1 + i % 3],
                  CASE WHEN i % 3 = 2 THEN 0 ELSE 4096 END, $7::date + interval '2 days'
             FROM generate_series(1, 15) i
         ) k`,
      [tenant, p.company, pr, r, PAID, ev, `${prev}-01`, `${cur}-01`],
    );
    await db.su.query('COMMIT');
    const expected = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM model_spend_reservations
          WHERE project_id = $1 AND state IN ('held','ambiguous') AND reserved_micros > 0
          ORDER BY created_at, id`,
        [pr],
      )
    ).rows.map((x) => x.id);
    expect(expected).toHaveLength(130);

    const walk = async (query: string) => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Awaited<ReturnType<typeof outstanding>> = await outstanding(
          pr,
          `${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        seen.push(...page.items.map((x) => x.reservationId));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor);
      return { seen, pages };
    };
    const all = await walk('limit=25');
    expect(all.pages).toBe(6);
    expect(all.seen).toEqual(expected);
    expect(new Set(all.seen).size).toBe(130);
    expect((await walk('')).pages).toBe(3); // 50 per page by default

    const first = await outstanding(pr, 'limit=25');
    expect(first.currentMonth).toBe(cur);
    expect(first.items.every((x) => x.month === prev && x.receipt === 'no_provider_response')).toBe(
      true,
    );
    expect(first.balances).toEqual([
      { month: prev, settledMicros: 0, heldMicros: 7000, current: false },
      { month: cur, settledMicros: 0, heldMicros: 12000, current: true },
    ]);
    const old = await walk(`month=${prev}&limit=30`);
    expect(old.seen).toEqual(expected.slice(0, 70));
    const now = await walk(`month=${cur}&state=held&limit=100`);
    expect(now.seen).toEqual(expected.slice(70));
    const onlyHeld = await outstanding(pr, 'state=held&limit=100');
    expect(
      onlyHeld.items.every((x) => x.state === 'held' && x.receipt === 'call_in_progress'),
    ).toBe(true);
    // A cursor belongs to its listing: not to another filter or project.
    const bad = await rustAlice
      .get(
        `/v1/projects/${pr}/spend-limit/holds?month=${prev}&cursor=${encodeURIComponent(first.nextCursor!)}`,
        h,
      )
      .expect(400);
    expect(bad.body.code).toBe('invalid_cursor');
    const other = await project('holds-other');
    await rustAlice
      .get(
        `/v1/projects/${other}/spend-limit/holds?cursor=${encodeURIComponent(first.nextCursor!)}&limit=25`,
        h,
      )
      .expect(400);
  });

  it('names what each hold needs; a hold settled between listing and opening; permissions and isolation', async () => {
    const pr = await project('holds-cases');
    const t1 = await task(pr);
    const r = await run(t1, pr, { route: 'ledger', state: 'failed' });
    const rid = receipt();
    const ok = await call(r, pr, { state: 'ambiguous', rid, at: "now() - interval '4 minutes'" });
    const noId = await call(r, pr, { state: 'ambiguous', at: "now() - interval '3 minutes'" });
    const inFlight = await call(r, pr, { state: 'held', at: "now() - interval '2 minutes'" });
    const other = await call(r, pr, {
      state: 'ambiguous',
      route: 'test:scripted',
      rid: `chatcmpl-${randomUUID()}`,
      at: "now() - interval '1 minute'",
    });
    const page = await outstanding(pr);
    expect(page.items.map((x) => [x.reservationId, x.receipt, x.month])).toEqual([
      [ok, 'available', cur],
      [noId, 'no_provider_response', cur],
      [inFlight, 'call_in_progress', cur],
      [other, 'unsupported_route', cur],
    ]);
    expect(page.items[0]).toMatchObject({
      state: 'ambiguous',
      reservedMicros: HOLD,
      route: STORED,
      providerResponseId: rid,
      source: { kind: 'task_run', runId: r, taskId: t1 },
    });

    // Missing provider id: the preview says why; the hold stays.
    const pv = SpendReconciliationPreview.parse(
      (await alice.get(holdPath(pr, noId), h).expect(200)).body,
    );
    expect(pv).toMatchObject({ matched: false, unmatched: { code: 'no_provider_response' } });

    // Members list holds but cannot preview or settle them; other tenants see nothing.
    expect((await outstanding(pr, '', dave)).items).toHaveLength(4);
    await dave.get(holdPath(pr, ok), h).expect(403);
    await dave.post(holdPath(pr, ok), { providerResponseId: rid }, h).expect(403);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/projects/${pr}/spend-limit/holds`, bh)
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/projects/${pr}/spend-limit/holds`, h)
      .expect(404);
    for (const q of [
      'month=2026-13',
      'limit=0',
      'limit=101',
      'state=settled',
      'extra=1',
      'month=a&month=b&state=no&cursor=&limit=101&extra=1',
    ]) {
      const [a, b] = await Promise.all(
        [alice, rustAlice].map((who) =>
          who.get(`/v1/projects/${pr}/spend-limit/holds?${q}`, h).expect(400),
        ),
      );
      expect(b.body.errors).toEqual(a.body.errors);
    }
    await rustAlice.get(`/v1/projects/${pr}/spend-limit/holds?cursor=garbage`, h).expect(400);
    await alice.get(`/v1/projects/${randomUUID()}/spend-limit/holds`, h).expect(404);

    // The worker settles the listed hold before the founder opens it.
    expect((await lateWorkerSettle(r, ok)).r.outcome).toBe('settled');
    const late = SpendReconciliationPreview.parse(
      (await alice.get(holdPath(pr, ok), h).expect(200)).body,
    );
    expect(late).toMatchObject({
      state: 'settled',
      matched: false,
      unmatched: { code: 'not_ambiguous' },
    });
    await reconcile(pr, ok, rid).expect(409);
    expect((await outstanding(pr)).items.map((x) => x.reservationId)).toEqual([
      noId,
      inFlight,
      other,
    ]);
    expect((await heads(pr))[cur]).toEqual({ settled: 10, held: 3 * HOLD });
  });
});
