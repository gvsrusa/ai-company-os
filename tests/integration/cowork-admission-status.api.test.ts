import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AdmissionRequestStatus,
  AgentRun,
  CompanyAdmissionLimits,
  RunAdmission,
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
 * Cowork 15b (ADR-0221): one admission request's read-only status, by request and by run, over
 * real requests (queued > admitted > started > settled, held > resumed, expired, an unattended $0
 * envelope, an unresolved provider outcome and a legacy run). Real PostgreSQL (RLS), Keycloak
 * tokens and Temporal; the admission scheduler is the real `schedule-admission` job. No worker
 * listens, so the test records a run's end (and its `RUN_STARTED` event) the way the worker would.
 * Capacity is 4 slots with 1 of headroom.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let tenant: string;
let h: Record<string, string>;
let p: Portfolio;
let agent: string;
const taskQueue = `admission-status-${randomUUID()}`;
const ADMISSION = {
  ADMISSION_CAPACITY: '4',
  ADMISSION_HEADROOM: '1',
  ADMISSION_DEADLINE_SECONDS: '3600',
};
const jobEnv = { ...ADMISSION, TEMPORAL_TASK_QUEUE: taskQueue, NODE_ENV: 'test' };
const ROUTE = 'test:scripted';
const runs: Record<string, string> = {};

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function task(title = `Task ${randomUUID().slice(0, 8)}`) {
  return Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title, description: 'Do it.' }, h)
        .expect(201)
    ).body,
  );
}
async function start() {
  const t = await task();
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: agent }, h).expect(202)).body,
  ).id;
}
async function unattended() {
  const t = await task();
  const d = await task();
  await alice
    .post(`/v1/tasks/${t.id}/dependencies`, { dependsOnTaskId: d.id, reason: 'needs it' }, h)
    .expect(201);
  const v = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
    .version;
  RunIntent.parse(
    (
      await alice
        .put(
          `/v1/tasks/${t.id}/run-intent`,
          { agentId: agent, expiresAt: new Date(Date.now() + 6 * 86_400_000).toISOString() },
          ifm(v),
        )
        .expect(200)
    ).body,
  );
  await alice.delete(`/v1/tasks/${t.id}/dependencies/${d.id}`, h);
  const [run] = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [t.id]);
  if (!run) throw new Error('the released task started no run');
  return run.id;
}
const finish = (runId: string) =>
  q(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified',
            started_at = coalesce(started_at, now()), ended_at = now()
      WHERE id = $1 AND state IN ('queued','running')`,
    [runId],
  );
/** The worker's first record of a started run. */
const started = (runId: string) =>
  q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT tenant_id, company_id, id,
            coalesce((SELECT max(seq) + 1 FROM run_events WHERE run_id = $1), 0), 'RUN_STARTED', '{}'
       FROM agent_runs WHERE id = $1`,
    [runId],
  );
const schedule = () => runNativeJob(db.runtimeUrl, 'schedule-admission', jobEnv);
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
async function recheck(runId: string) {
  await arrange(
    `UPDATE admission_requests SET checked_at = now() - interval '1 minute', leased_until = NULL WHERE run_id = $1`,
    [runId],
  );
  await q(`UPDATE run_dispatches SET claimed_until = NULL WHERE run_id = $1`, [runId]);
}
async function asWorker(runId: string, sql: string, args: unknown[] = []) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
      [tenant, runId],
    );
    await c.query(sql, args);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    await c.end();
  }
}
const requestId = async (runId: string) =>
  (await q<{ id: string }>('SELECT id FROM admission_requests WHERE run_id = $1', [runId]))[0]!.id;
const byRequest = async (id: string) =>
  AdmissionRequestStatus.parse(
    (await alice.get(`/v1/companies/${p.company}/admission-requests/${id}`, h).expect(200)).body,
  );
const byRun = async (runId: string) =>
  RunAdmission.parse((await alice.get(`/v1/agent-runs/${runId}/admission`, h).expect(200)).body);
const listed = async () =>
  CompanyAdmissionLimits.parse(
    (await alice.get(`/v1/companies/${p.company}/admission-limits`, h).expect(200)).body,
  ).requests.map((r) => r.requestId);
/** Every admission and dispatch row with its row version: a read must leave all of them alone. */
const snapshot = () =>
  q(
    `SELECT r.id, r.xmin::text AS x, r.state, r.checked_at, r.leased_until,
            (SELECT string_agg(s.xmin::text || s.state, ',' ORDER BY s.resource_kind)
               FROM admission_reservations s WHERE s.request_id = r.id) AS res,
            (SELECT d.xmin::text || d.state FROM run_dispatches d WHERE d.run_id = r.run_id) AS d
       FROM admission_requests r ORDER BY r.id`,
  );
const live = async () =>
  (await q<{ id: string }>(`SELECT id FROM agent_runs WHERE state IN ('queued','running')`)).map(
    (r) => r.id,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue, env: ADMISSION });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'admission-status');
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  await alice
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
      ifm(0),
    )
    .expect(200);
  agent = (
    await alice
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
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('one admission request, read-only (Cowork 15b)', () => {
  it('follows queued > admitted > started > settled, and resolves after leaving the 50-row list', async () => {
    for (const k of ['a1', 'a2', 'a3']) runs[k] = await start();
    runs.a4 = await start();
    const id = await requestId(runs.a4);
    const queued = await byRequest(id);
    expect(queued).toMatchObject({
      requestId: id,
      runId: runs.a4,
      companyId: p.company,
      projectId: p.commerceProject,
      disposition: 'queued',
      reason: 'capacity',
      attended: true,
      bound: null,
      admittedAt: null,
      runStartedAt: null,
      endedAt: null,
      slot: null,
      spend: null,
      reservedMicros: null,
      settledMicros: null,
      outstandingMicros: null,
      limits: null,
    });
    expect(Date.parse(queued.checkedAt)).toBeGreaterThanOrEqual(Date.parse(queued.queuedAt));
    // The run's view is the same projection.
    expect((await byRun(runs.a4)).request).toEqual(queued);

    // Refreshing issues no writes: no request, reservation or dispatch row changes.
    const before = await snapshot();
    for (let i = 0; i < 3; i += 1) {
      await byRequest(id);
      await byRun(runs.a4);
    }
    expect(await snapshot()).toEqual(before);

    await finish(runs.a1!);
    await schedule();
    const admitted = await byRequest(id);
    expect(admitted).toMatchObject({
      disposition: 'admitted',
      reason: null,
      bound: 'none',
      runStartedAt: null,
      slot: { state: 'admitted', settledAt: null },
      spend: null,
    });
    expect(admitted.admittedAt).not.toBeNull();

    // Admission is not the start: the start shows only once the run records it.
    await started(runs.a4);
    const running = await byRequest(id);
    expect(running.runStartedAt).not.toBeNull();
    expect(Date.parse(running.runStartedAt!)).toBeGreaterThanOrEqual(
      Date.parse(running.admittedAt!),
    );

    await finish(runs.a4);
    const settled = await byRequest(id);
    expect(settled).toMatchObject({ disposition: 'settled', spend: null });
    expect(settled.slot).toMatchObject({ state: 'settled' });
    expect(settled.slot!.settledAt).not.toBeNull();
    expect(settled.endedAt).not.toBeNull();
    // Gone from the company's waiting list, still resolvable by request and by run.
    expect(await listed()).not.toContain(id);
    expect((await byRun(runs.a4)).request?.requestId).toBe(id);
    expect((await byRun(runs.a1!)).request).toMatchObject({ disposition: 'settled' });
  });

  it('a held request keeps its identity through a restart and duplicate wakes, then resumes', async () => {
    runs.a5 = await start(); // a2, a3, a5 hold the three slots this tenant may use
    runs.a6 = await start();
    const id = await requestId(runs.a6);
    expect((await byRequest(id)).disposition).toBe('queued');
    const adm = (await alice.get(`/v1/companies/${p.company}/admission`, h).expect(200)).body;
    await alice
      .put(
        `/v1/companies/${p.company}/admission`,
        { paused: true, reason: 'Investigating' },
        ifm(adm.generation),
      )
      .expect(200);
    await finish(runs.a5);
    await schedule();
    expect(await byRequest(id)).toMatchObject({
      disposition: 'held',
      reason: 'paused',
      slot: null,
      admittedAt: null,
    });

    await api.restart();
    await recheck(runs.a6);
    await Promise.all([schedule(), schedule()]);
    expect(await byRequest(id)).toMatchObject({ requestId: id, disposition: 'held' });

    await alice
      .put(
        `/v1/companies/${p.company}/admission`,
        { paused: false, reason: 'Resolved' },
        ifm(adm.generation + 1),
      )
      .expect(200);
    await recheck(runs.a6);
    await Promise.all([schedule(), schedule()]);
    const resumed = await byRequest(id);
    expect(resumed).toMatchObject({ requestId: id, disposition: 'admitted', reason: null });
    expect(resumed.slot).toMatchObject({ state: 'admitted' });
    // Converged on one durable request and one slot.
    expect(await q('SELECT 1 FROM admission_requests WHERE run_id = $1', [runs.a6])).toHaveLength(
      1,
    );
    expect(
      await q(
        `SELECT 1 FROM admission_reservations WHERE request_id = $1 AND resource_kind = 'slot'`,
        [id],
      ),
    ).toHaveLength(1);
    expect(await byRequest(id)).toEqual(resumed);
  });

  it('an expired request shows its deadline and end, with nothing reserved', async () => {
    runs.a7 = await start(); // a2, a3, a6 hold the slots
    const id = await requestId(runs.a7);
    await arrange(
      `UPDATE admission_requests SET received_at = now() - interval '2 hours', queued_at = now() - interval '2 hours',
              deadline_at = now() - interval '1 second' WHERE run_id = $1`,
      [runs.a7],
    );
    await schedule();
    const expired = await byRequest(id);
    expect(expired).toMatchObject({
      disposition: 'expired',
      reason: 'deadline',
      admittedAt: null,
      slot: null,
      spend: null,
    });
    expect(expired.endedAt).not.toBeNull();
    expect(Date.parse(expired.deadlineAt)).toBeLessThanOrEqual(Date.parse(expired.endedAt!));
    for (const r of await live()) await finish(r);
  });

  it('keeps attended null spend apart from an unauthorized unattended $0 envelope', async () => {
    runs.u0 = await unattended();
    const zero = (await byRun(runs.u0)).request!;
    expect(zero).toMatchObject({
      attended: false,
      disposition: 'admitted',
      bound: 'unauthorized',
      reservedMicros: 0,
      settledMicros: 0,
      outstandingMicros: 0,
      spend: { state: 'admitted', settledAt: null },
      limits: null,
    });
    await finish(runs.u0);
    const done = (await byRun(runs.u0)).request!;
    expect(done).toMatchObject({ disposition: 'settled', reservedMicros: 0 });
    expect(done.spend).toMatchObject({ state: 'settled' });
    expect(done.spend!.settledAt).not.toBeNull();
    // The attended run from the first test: no envelope at all.
    expect((await byRun(runs.a2!)).request).toMatchObject({ attended: true, spend: null });
  });

  it('an unresolved provider outcome is fenced, distinct from its later settlement', async () => {
    const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    await alice
      .put(
        `/v1/companies/${p.company}/admission-limits`,
        { perOccurrenceMicros: 600_000, rolling24hMicros: 1_000_000, expiresAt },
        ifm(0),
      )
      .expect(200);
    runs.u1 = await unattended();
    await asWorker(
      runs.u1,
      `SELECT auth.model_spend_reserve($1, 'step', 1, $2, NULL, 0, $3, 10, $4, NULL, false)`,
      ['c1', ROUTE, 1000, 100_000],
    );
    await asWorker(runs.u1, `SELECT auth.model_spend_mark_ambiguous($1, 'may have been billed')`, [
      'c1',
    ]);
    await finish(runs.u1);
    const fenced = (await byRun(runs.u1)).request!;
    expect(fenced).toMatchObject({
      disposition: 'reconciliationRequired',
      reason: 'unknownOutcome',
      bound: 'occurrence',
      reservedMicros: 600_000,
      outstandingMicros: 100_000,
      spend: { state: 'reconciliationRequired', settledAt: null },
      limits: { version: 1, status: 'active', basis: 'current' },
    });
    expect(fenced.slot).toMatchObject({ state: 'settled' });
    expect(await listed()).toContain(fenced.requestId);

    await q(
      `UPDATE model_spend_reservations SET state = 'settled', settled_micros = 50000, prompt_tokens = 0, completion_tokens = 50000
        WHERE agent_run_id = $1`,
      [runs.u1],
    );
    const resolved = await byRequest(fenced.requestId);
    expect(resolved).toMatchObject({
      disposition: 'settled',
      settledMicros: 50_000,
      outstandingMicros: 0,
      spend: { state: 'settled' },
    });
    expect(resolved.spend!.settledAt).not.toBeNull();
  });

  it('a run with no admission record says so', async () => {
    runs.legacy = await start();
    const id = await requestId(runs.legacy);
    await arrange(`DELETE FROM admission_reservations WHERE request_id = $1`, [id]);
    await arrange(`DELETE FROM admission_requests WHERE id = $1`, [id]);
    expect(await byRun(runs.legacy)).toEqual({ runId: runs.legacy, request: null });
    await alice.get(`/v1/companies/${p.company}/admission-requests/${id}`, h).expect(404);
    await finish(runs.legacy);
  });
});
