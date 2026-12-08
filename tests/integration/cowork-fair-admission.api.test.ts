import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CompanyAdmissionLimits,
  InvitationCreated,
  RunIntent,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * Cowork 15 (ADR-0221): fair admission of distinct tasks and aggregate reservation of unattended
 * spend. Real PostgreSQL (RLS), Keycloak tokens and Temporal. No worker listens on the task queue,
 * so an admitted run keeps its execution slot until the test ends it the way the worker would
 * (a terminal update of the run); the run-bound worker role makes provider-call reservations
 * itself through the real ledger functions. The admission scheduler runs as the real
 * `aicos-api schedule-admission` job; capacity is 4 slots with 1 slot of headroom.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner of tenant A
let dave: ApiClient; // member of tenant A
let bob: ApiClient; // owner of tenant B
const taskQueue = `fair-admission-${randomUUID()}`;
const ADMISSION = {
  ADMISSION_CAPACITY: '4',
  ADMISSION_HEADROOM: '1',
  ADMISSION_DEADLINE_SECONDS: '3600',
};
const jobEnv = { ...ADMISSION, TEMPORAL_TASK_QUEUE: taskQueue, NODE_ENV: 'test' };
const ROUTE = 'test:scripted';

interface Side {
  who: ApiClient;
  tenant: string;
  h: Record<string, string>;
  p: Portfolio;
  agent: string;
}
let A: Side;
let B: Side;

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (s: Side, v: number) => ({ ...s.h, 'If-Match': `"${v}"` });

async function side(who: ApiClient, slug: string): Promise<Side> {
  const tenant = await createTenant(who, slug);
  const h = { 'X-Tenant-Id': tenant };
  const p = await seedPortfolio(who, tenant);
  await who
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: [ROUTE],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
        maxCostMicros: 2_000_000,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  const agent = (
    await who
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'builder',
          name: 'Builder',
          roleTitle: 'Engineer',
          instructions: 'Build it.',
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { who, tenant, h, p, agent };
}

async function task(s: Side, title = `Task ${randomUUID().slice(0, 8)}`) {
  return Task.parse(
    (
      await s.who
        .post(`/v1/projects/${s.p.commerceProject}/tasks`, { title, description: 'Do it.' }, s.h)
        .expect(201)
    ).body,
  );
}
async function readyTask(s: Side) {
  const t = await task(s);
  await s.who
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(s, t.version))
    .expect(200);
  return t.id;
}
/** A direct start: always the original 202 response with the queued run. */
async function start(s: Side) {
  const taskId = await readyTask(s);
  const res = await s.who.post(`/v1/tasks/${taskId}/runs`, { agentId: s.agent }, s.h).expect(202);
  return AgentRun.parse(res.body);
}
/** Unattended work: authorized in advance, started when its last dependency is removed. */
async function unattended(s: Side) {
  const t = await task(s);
  const d = await task(s);
  await s.who
    .post(`/v1/tasks/${t.id}/dependencies`, { dependsOnTaskId: d.id, reason: 'needs it' }, s.h)
    .expect(201);
  const v = TaskDetail.parse((await s.who.get(`/v1/tasks/${t.id}`, s.h).expect(200)).body).task
    .version;
  RunIntent.parse(
    (
      await s.who
        .put(
          `/v1/tasks/${t.id}/run-intent`,
          { agentId: s.agent, expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString() },
          ifm(s, v),
        )
        .expect(200)
    ).body,
  );
  await s.who.delete(`/v1/tasks/${t.id}/dependencies/${d.id}`, s.h);
  const [run] = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [t.id]);
  if (!run) throw new Error('the released task started no run');
  return run.id;
}

const request = async (runId: string) =>
  (
    await q<{
      id: string;
      state: string;
      reason: string | null;
      bound: string | null;
      attended: boolean;
    }>('SELECT id, state, reason, bound, attended FROM admission_requests WHERE run_id = $1', [
      runId,
    ])
  )[0];
const reservations = async (runId: string) =>
  q<{
    resource_kind: string;
    state: string;
    reserved_micros: string;
    settled_micros: string;
    outstanding_micros: string;
  }>(
    `SELECT s.resource_kind, s.state, s.reserved_micros, s.settled_micros, s.outstanding_micros
       FROM admission_reservations s JOIN admission_requests r ON r.id = s.request_id
      WHERE r.run_id = $1 ORDER BY s.resource_kind`,
    [runId],
  );
const dispatch = async (runId: string) =>
  (
    await q<{ state: string; last_error: string | null }>(
      'SELECT state, last_error FROM run_dispatches WHERE run_id = $1',
      [runId],
    )
  )[0]!;
/** The run ends the way the worker records it; the database settles its admission. */
const finish = (runId: string) =>
  q(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified',
            started_at = coalesce(started_at, now()), ended_at = now()
      WHERE id = $1 AND state IN ('queued','running')`,
    [runId],
  );
const schedule = () => runNativeJob(db.runtimeUrl, 'schedule-admission', jobEnv);
const limits = async (s: Side, who = s.who) =>
  CompanyAdmissionLimits.parse(
    (await who.get(`/v1/companies/${s.p.company}/admission-limits`, s.h).expect(200)).body,
  );
/** Arrange time-dependent state (deadline, check time, settlement time) without its triggers. */
async function arrange(sql: string, values: unknown[]) {
  const c = new pg.Client({ connectionString: db.superUrl });
  await c.connect();
  try {
    await c.query(`SET session_replication_role = replica`);
    await c.query(sql, values);
  } finally {
    await c.end();
  }
}

/** The next scheduler pass may decide this waiting request again at once (no 5 s recheck delay). */
async function recheck(runId: string) {
  await arrange(
    `UPDATE admission_requests SET checked_at = now() - interval '1 minute', leased_until = NULL WHERE run_id = $1`,
    [runId],
  );
  await q(`UPDATE run_dispatches SET claimed_until = NULL WHERE run_id = $1`, [runId]);
}

/** The run-bound worker role, reserving or settling its own provider calls through the ledger. */
async function asWorker<T>(s: Side, runId: string, sql: string, args: unknown[] = []) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
      [s.tenant, runId],
    );
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows[0] as T;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
/** One paid call bound: 1 microdollar per output token, nothing for the prompt. */
const reserve = (s: Side, runId: string, key: string, micros: number, paid = true) =>
  asWorker<{ r: { outcome: string } }>(
    s,
    runId,
    `SELECT auth.model_spend_reserve($1, 'step', 1, $2, NULL, 0, $3, 10, $4, NULL, false) AS r`,
    [key, ROUTE, paid ? 1000 : 0, micros],
  );
const settle = (s: Side, runId: string, key: string, completion: number) =>
  asWorker(s, runId, `SELECT auth.model_spend_settle($1, 0, $2) AS r`, [key, completion]);
const ambiguous = (s: Side, runId: string, key: string) =>
  asWorker(s, runId, `SELECT auth.model_spend_mark_ambiguous($1, 'may have been billed') AS r`, [
    key,
  ]);
const refusal = (p: Promise<unknown>) =>
  p.then(
    () => 'admitted',
    (e: Error) => e.message,
  );
const live = async (s: Side) =>
  (
    await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('queued','running')`,
      [s.tenant],
    )
  ).map((r) => r.id);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue, env: ADMISSION });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  A = await side(alice, 'fair-admission-a');
  B = await side(bob, 'fair-admission-b');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${A.tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

const runs: Record<string, string> = {};

describe('fair admission of distinct tasks (capacity 4, headroom 1)', () => {
  it('admits up to the shared capacity, queues the rest with the original response, and keeps headroom for another tenant', async () => {
    for (const k of ['a1', 'a2', 'a3']) {
      const run = await start(A);
      runs[k] = run.id;
      expect(await request(run.id)).toMatchObject({
        state: 'admitted',
        attended: true,
        bound: 'none',
      });
      expect((await dispatch(run.id)).state).toBe('started');
    }
    const a4 = await start(A);
    runs.a4 = a4.id;
    // Same 202 shape and identity as an admitted start; the run waits for a slot.
    expect(a4.state).toBe('queued');
    expect(await request(a4.id)).toMatchObject({ state: 'queued', reason: 'capacity' });
    expect(await dispatch(a4.id)).toMatchObject({
      state: 'pending',
      last_error: 'admission_queued: capacity',
    });
    expect(await reservations(a4.id)).toEqual([]);

    // Tenant B has nothing running: it starts at once in the headroom.
    runs.b1 = (await start(B)).id;
    expect(await request(runs.b1)).toMatchObject({ state: 'admitted' });
    runs.b2 = (await start(B)).id;
    expect(await request(runs.b2)).toMatchObject({ state: 'queued', reason: 'capacity' });

    // Each tenant sees only its own requests; nothing reveals the other tenant's queue.
    const a = await limits(A);
    expect(a.counts).toMatchObject({ queued: 1, admitted: 3 });
    expect(a.requests.map((r) => [r.runId, r.disposition, r.reason])).toEqual([
      [a4.id, 'queued', 'capacity'],
    ]);
    const b = await limits(B);
    expect(b.counts).toMatchObject({ queued: 1, admitted: 1 });
    expect(JSON.stringify(b)).not.toContain(a4.id);
    expect(JSON.stringify(b)).not.toContain(A.tenant);
  });

  it('rotates to the tenant with fewer slots in use, whatever the order of arrival, under concurrent schedulers', async () => {
    await finish(runs.a1!);
    await finish(runs.b1!);
    // Two schedulers at once: still one admission per free shared slot.
    const passes = await Promise.all([schedule(), schedule()]);
    expect(passes.reduce((n, p) => n + (p.started ?? 0), 0)).toBe(1);
    // B (no slot in use) goes before A's older request (A still holds two slots).
    expect(await request(runs.b2!)).toMatchObject({ state: 'admitted' });
    expect((await dispatch(runs.b2!)).state).toBe('started');
    expect(await request(runs.a4!)).toMatchObject({ state: 'queued', reason: 'capacity' });
    expect(await reservations(runs.b2!)).toMatchObject([{ resource_kind: 'slot' }]);
  });

  it('starts a waiting request once when a slot frees, despite duplicate deliverers', async () => {
    await finish(runs.a2!);
    // The reconciler (a duplicate deliverer) and two schedulers race for the same request.
    await q(`UPDATE run_dispatches SET due_at = now() - interval '1 second' WHERE run_id = $1`, [
      runs.a4,
    ]);
    await Promise.all([
      schedule(),
      schedule(),
      runNativeJob(db.runtimeUrl, 'reconcile-dispatches', jobEnv),
    ]);
    expect(await request(runs.a4!)).toMatchObject({ state: 'admitted' });
    expect((await dispatch(runs.a4!)).state).toBe('started');
    expect(await reservations(runs.a4!)).toHaveLength(1);
    const [{ n }] = (await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE resource_id = $1 AND action = 'agent_run.dispatch_recovered'`,
      [runs.a4],
    )) as [{ n: number }];
    expect(n).toBe(1);
    // Slots in use never exceed the capacity.
    const [{ slots }] = (await q<{ slots: number }>(
      `SELECT count(*)::int AS slots FROM admission_reservations WHERE resource_kind = 'slot' AND state = 'admitted'`,
    )) as [{ slots: number }];
    expect(slots).toBeLessThanOrEqual(4);
  });

  it('resumes the same reservation after a restart between reserve and dispatch', async () => {
    // a3, a4 (A) and b2 (B) hold slots: a5 waits.
    runs.a5 = (await start(A)).id;
    expect(await request(runs.a5)).toMatchObject({ state: 'queued' });
    await finish(runs.b2!);
    // Reserve exactly as the scheduler does, then "crash" before the workflow start.
    const c = new pg.Client({ connectionString: db.superUrl });
    await c.connect();
    const r = (
      await q<{ company_id: string; project_id: string; task_id: string; created_at: Date }>(
        'SELECT company_id, project_id, task_id, created_at FROM agent_runs WHERE id = $1',
        [runs.a5],
      )
    )[0]!;
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true),
              set_config('app.user_id', auth.service_principal($1::uuid)::text, true)`,
      [A.tenant],
    );
    const decided = await c.query<{ d: { state: string } }>(
      `SELECT auth.admission_decide($1,$2,$3,$4,NULL,NULL,true,$5,0,'none',NULL,4,1,3600,1200) AS d`,
      [r.company_id, r.project_id, r.task_id, runs.a5, r.created_at],
    );
    await c.query('COMMIT');
    await c.end();
    expect(decided.rows[0]!.d.state).toBe('admitted');
    expect((await dispatch(runs.a5)).state).toBe('pending');
    await api.restart();
    await q(
      `UPDATE run_dispatches SET due_at = now() - interval '1 second', claimed_until = NULL WHERE run_id = $1`,
      [runs.a5],
    );
    await runNativeJob(db.runtimeUrl, 'reconcile-dispatches', jobEnv);
    expect((await dispatch(runs.a5)).state).toBe('started');
    expect(await request(runs.a5)).toMatchObject({ state: 'admitted' });
    expect(await reservations(runs.a5)).toHaveLength(1);
  });

  it('expires a request at its deadline visibly and makes the task ready again', async () => {
    runs.a6 = (await start(A)).id;
    expect(await request(runs.a6)).toMatchObject({ state: 'queued' });
    await arrange(
      `UPDATE admission_requests SET received_at = now() - interval '2 hours', queued_at = now() - interval '2 hours',
              deadline_at = now() - interval '1 second' WHERE run_id = $1`,
      [runs.a6],
    );
    await schedule();
    expect(await request(runs.a6)).toMatchObject({ state: 'expired', reason: 'deadline' });
    const [run] = await q<{ state: string; failure_reason: string; task_state: string }>(
      `SELECT r.state, r.failure_reason, t.state AS task_state FROM agent_runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = $1`,
      [runs.a6],
    );
    expect(run).toMatchObject({ state: 'failed', task_state: 'ready' });
    expect(run!.failure_reason).toMatch(/^admission_expired/);
    expect((await dispatch(runs.a6)).state).toBe('refused');
    const seen = (await limits(A)).requests.find((x) => x.runId === runs.a6);
    expect(seen).toMatchObject({ disposition: 'expired', reason: 'deadline' });
  });

  it('a pause holds waiting work without a slot, survives a restart, and resume admits it', async () => {
    // Fill capacity: a3, a4, a5 (A) and b3 (B, headroom); b4 waits.
    runs.b3 = (await start(B)).id;
    runs.b4 = (await start(B)).id;
    expect(await request(runs.b4)).toMatchObject({ state: 'queued', reason: 'capacity' });
    const adm = (await bob.get(`/v1/companies/${B.p.company}/admission`, B.h).expect(200)).body;
    await bob
      .put(
        `/v1/companies/${B.p.company}/admission`,
        { paused: true, reason: 'Investigating' },
        ifm(B, adm.generation),
      )
      .expect(200);
    await finish(runs.a3!);
    await finish(runs.a4!);
    await schedule();
    expect(await request(runs.b4)).toMatchObject({ state: 'held', reason: 'paused' });
    expect(await reservations(runs.b4)).toEqual([]);
    expect((await limits(B)).requests[0]).toMatchObject({ disposition: 'held', reason: 'paused' });

    await api.restart();
    await recheck(runs.b4!);
    await schedule();
    expect(await request(runs.b4)).toMatchObject({ state: 'held', reason: 'paused' });

    await bob
      .put(
        `/v1/companies/${B.p.company}/admission`,
        { paused: false, reason: 'Resolved' },
        ifm(B, adm.generation + 1),
      )
      .expect(200);
    await recheck(runs.b4!);
    await schedule();
    expect(await request(runs.b4)).toMatchObject({ state: 'admitted' });
    expect((await dispatch(runs.b4)).state).toBe('started');
  });

  it('a run that ends settles its slot once, even when its completion is recorded twice', async () => {
    await finish(runs.b4!);
    const once = await q<{ settled_at: Date }>(
      `SELECT s.settled_at FROM admission_reservations s JOIN admission_requests r ON r.id = s.request_id WHERE r.run_id = $1`,
      [runs.b4],
    );
    // A lost acknowledgement: the worker records the same completion again.
    await q(`UPDATE agent_runs SET state = 'succeeded' WHERE id = $1`, [runs.b4]);
    expect(
      await q(
        `SELECT s.settled_at FROM admission_reservations s JOIN admission_requests r ON r.id = s.request_id WHERE r.run_id = $1`,
        [runs.b4],
      ),
    ).toEqual(once);
    expect(await request(runs.b4!)).toMatchObject({ state: 'settled' });
    for (const id of [...(await live(A)), ...(await live(B))]) await finish(id);
  });
});

describe('unattended spend reservations', () => {
  const u: Record<string, string> = {};

  it('defaults unattended paid work to $0: free calls run, the first paid call is refused', async () => {
    u.free = await unattended(A);
    expect(await request(u.free)).toMatchObject({
      state: 'admitted',
      attended: false,
      bound: 'unauthorized',
    });
    expect(await reservations(u.free)).toMatchObject([
      { resource_kind: 'slot' },
      { resource_kind: 'spend', reserved_micros: '0' },
    ]);
    expect((await reserve(A, u.free, 'free-1', 500, false)).r.outcome).toBe('reserved');
    expect(await refusal(reserve(A, u.free, 'paid-1', 500))).toMatch(
      /run_effect_refused: unattended_spend_exceeded/,
    );
    await finish(u.free);
    expect(await request(u.free)).toMatchObject({ state: 'settled' });
  });

  it('only an owner authorizes; the per-occurrence and rolling 24 h limits size each envelope', async () => {
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await dave
      .put(
        `/v1/companies/${A.p.company}/admission-limits`,
        { perOccurrenceMicros: 600_000, rolling24hMicros: 1_000_000, expiresAt },
        { ...A.h, 'If-Match': '"0"' },
      )
      .expect(403);
    const set = CompanyAdmissionLimits.parse(
      (
        await alice
          .put(
            `/v1/companies/${A.p.company}/admission-limits`,
            { perOccurrenceMicros: 600_000, rolling24hMicros: 1_000_000, expiresAt },
            { ...A.h, 'If-Match': '"0"' },
          )
          .expect(200)
      ).body,
    );
    expect(set).toMatchObject({ version: 1, status: 'active', changePermitted: true });

    u.one = await unattended(A);
    expect(await request(u.one)).toMatchObject({ state: 'admitted', bound: 'occurrence' });
    expect((await reservations(u.one))[1]).toMatchObject({ reserved_micros: '600000' });
    // The company's remainder (1,000,000 - the open 600,000 envelope) binds the next one.
    u.two = await unattended(A);
    expect(await request(u.two)).toMatchObject({ state: 'admitted', bound: 'company' });
    expect((await reservations(u.two))[1]).toMatchObject({ reserved_micros: '400000' });
    // Nothing left: held with the exhausted budget named, holding no slot.
    u.three = await unattended(A);
    expect(await request(u.three)).toMatchObject({
      state: 'held',
      reason: 'budget_exhausted',
      bound: 'company',
    });
    expect(await reservations(u.three)).toEqual([]);
    const seen = await limits(A);
    expect(seen.requests.find((r) => r.runId === u.three)).toMatchObject({
      disposition: 'held',
      reason: 'budgetExhausted',
    });
    expect(seen.usage.openEnvelopeMicros).toBe(1_000_000);
    expect(seen.usage.remainingMicros).toBe(0);
  });

  it('every paid call fits its envelope; settled and unknown outcomes are each counted once', async () => {
    expect((await reserve(A, u.one!, 'c1', 500_000)).r.outcome).toBe('reserved');
    expect(await refusal(reserve(A, u.one!, 'c2', 200_000))).toMatch(/unattended_spend_exceeded/);
    await settle(A, u.one!, 'c1', 300_000);
    await settle(A, u.one!, 'c1', 300_000); // a repeated settlement is not counted again
    expect((await reservations(u.one!))[1]).toMatchObject({
      settled_micros: '300000',
      outstanding_micros: '0',
    });
    expect((await reserve(A, u.two!, 'c1', 100_000)).r.outcome).toBe('reserved');
    await ambiguous(A, u.two!, 'c1');
    await finish(u.one!);
    await finish(u.two!);
    expect(await request(u.one!)).toMatchObject({ state: 'settled' });
    expect(await request(u.two!)).toMatchObject({
      state: 'reconciliation_required',
      reason: 'unknown_outcome',
    });
    expect((await reservations(u.two!))[1]).toMatchObject({
      state: 'reconciliation_required',
      outstanding_micros: '100000',
    });
    expect((await limits(A)).requests.find((r) => r.runId === u.two)?.disposition).toBe(
      'reconciliationRequired',
    );

    // Now committed: 300,000 settled + 100,000 unresolved; the held request fits 600,000.
    await arrange(
      `UPDATE admission_requests SET checked_at = now() - interval '1 minute', leased_until = NULL WHERE run_id = $1`,
      [u.three],
    );
    await schedule();
    expect(await request(u.three!)).toMatchObject({ state: 'admitted', bound: 'occurrence' });
    expect((await reservations(u.three!))[1]).toMatchObject({ reserved_micros: '600000' });

    // The unknown outcome is resolved (settled at its provider's figure): settled once.
    await q(
      `UPDATE model_spend_reservations SET state = 'settled', settled_micros = 50000, prompt_tokens = 0, completion_tokens = 50000
        WHERE agent_run_id = $1`,
      [u.two],
    );
    expect(await request(u.two!)).toMatchObject({ state: 'settled' });
    expect((await reservations(u.two!))[1]).toMatchObject({
      state: 'settled',
      settled_micros: '50000',
      outstanding_micros: '0',
    });
  });

  it('settled spend leaves the rolling window after 24 h', async () => {
    // Committed: u1 300,000 + u2 50,000 settled, u3's open 600,000 envelope -> 50,000 left.
    u.four = await unattended(A);
    expect((await reservations(u.four))[1]).toMatchObject({ reserved_micros: '50000' });
    expect(await request(u.four)).toMatchObject({ bound: 'company' });
    await arrange(
      `UPDATE admission_reservations SET settled_at = now() - interval '24 hours 1 second'
        WHERE request_id = (SELECT id FROM admission_requests WHERE run_id = $1) AND resource_kind = 'spend'`,
      [u.one],
    );
    u.five = await unattended(A);
    // 1,000,000 - 50,000 (u2) - 600,000 (u3) - 50,000 (u4) = 300,000.
    expect((await reservations(u.five))[1]).toMatchObject({ reserved_micros: '300000' });
  });

  it('lowering the authorization fences the next paid call of an admitted run', async () => {
    expect((await reserve(A, u.three!, 'c1', 100_000)).r.outcome).toBe('reserved');
    const cur = await limits(A);
    await alice
      .put(
        `/v1/companies/${A.p.company}/admission-limits`,
        { perOccurrenceMicros: 0, rolling24hMicros: 0, expiresAt: cur.expiresAt },
        { ...A.h, 'If-Match': `"${cur.version}"` },
      )
      .expect(200);
    expect(await refusal(reserve(A, u.three!, 'c2', 1_000))).toMatch(/unattended_spend_exceeded/);
    // Free calls and the already-authorized call are unaffected.
    expect((await reserve(A, u.three!, 'f1', 1_000, false)).r.outcome).toBe('reserved');
    expect((await limits(A)).status).toBe('revoked');
    // A newly released unattended run now gets $0.
    await finish(u.four!);
    await finish(u.five!);
    u.six = await unattended(A);
    expect(await request(u.six)).toMatchObject({ state: 'admitted', bound: 'unauthorized' });
  });
});
