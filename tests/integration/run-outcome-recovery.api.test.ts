import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { InvitationCreated, RunOutcomeCheck, Task } from '@aicos/contracts';
import { createDb, withTenantTx } from '@aicos/database';
import { signEnvelope } from '@aicos/agent-runtime';
import { createActivities } from '../../apps/worker/src/activities.js';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { RunOutcomeReconciler } from '../../apps/api/src/runtime/run-outcome.reconciler.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import {
  client,
  createTenant,
  startApi,
  TEST_ENVELOPE_KEY,
  type ApiClient,
  type TestApi,
} from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Recovering a task whose dispatched workflow ended without recording an outcome (ADR-0093).
 * Real PostgreSQL with RLS, real Keycloak users, real Temporal and the real worker (run-bound
 * role, scripted model). Termination is Temporal's own `terminate`; an unreachable service is a
 * real Temporal client pointed at a closed port; missing history is a dispatch settled as started
 * whose workflow does not exist.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agentId: string;
const ids: Record<string, string> = {};
const workflows: string[] = [];
const taskQueue = `test-outcome-${randomUUID()}`;
let model = new ScriptedModel(() => ({ content: 'done' }));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const reconciler = () => api.app.get(RunOutcomeReconciler);
const runtime = () => api.app.get(RuntimeService);
const wf = (runId: string) => api.deps.temporal.workflow.getHandle(`agent-run-${runId}`);
const ctx = (): Ctx => ({
  scope: { tenantId: tenant, userId: ids.alice! },
  correlationId: randomUUID(),
});

async function readyTask(title: string) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id;
}
async function startRun(taskId: string) {
  const r = (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202))
    .body as RunView;
  workflows.push(r.id);
  return r;
}
const task = async (id: string) =>
  (
    await db.su.query<{ state: string; version: number }>(
      'SELECT state, version FROM tasks WHERE id = $1',
      [id],
    )
  ).rows[0]!;
interface RunView {
  id: string;
  state: string;
  outcome: string | null;
  failureReason: string | null;
  usage: Record<string, number>;
}
const run = async (id: string) =>
  (await alice.get(`/v1/agent-runs/${id}`, h).expect(200)).body as RunView;
const eventsOf = async (runId: string) =>
  (
    await db.su.query<{ seq: number; type: string; payload: Record<string, unknown> }>(
      'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
      [runId],
    )
  ).rows;
const TERMINAL = ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED'];
const terminalEvents = async (runId: string) =>
  (await eventsOf(runId)).filter((e) => TERMINAL.includes(e.type));
const checkRow = async (runId: string) =>
  (
    await db.su.query<{
      state: string;
      workflow_status: string | null;
      checks: number;
      next_check_at: Date;
    }>(
      'SELECT state, workflow_status, checks, next_check_at FROM run_outcome_checks WHERE run_id = $1',
      [runId],
    )
  ).rows[0];
async function until(f: () => Promise<boolean>, what: string, timeoutMs = 40_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const hasEvent = (runId: string, type: string, n = 1) =>
  until(
    async () => (await eventsOf(runId)).filter((e) => e.type === type).length >= n,
    `${n} ${type} on ${runId}`,
  );

/** A committed run whose hand-off is settled as started, with no worker ever touching it. */
async function settledRun(title: string, workflow: 'terminated' | 'missing') {
  const taskId = await readyTask(title);
  const c = ctx();
  const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
    runtime().createRun(trx, c, taskId, agentId),
  );
  if (workflow === 'terminated') {
    // The real workflow id on a queue nobody serves, then terminated by Temporal.
    await api.deps.temporal.workflow.start('agentRun', {
      taskQueue: `nobody-${randomUUID()}`,
      workflowId: `agent-run-${r.id}`,
      args: ['not-a-token'],
    });
    await wf(r.id).terminate('test: ended before any outcome');
  }
  await db.su.query(
    `UPDATE run_dispatches SET state = 'started', settled_at = now() - interval '1 hour' WHERE run_id = $1`,
    [r.id],
  );
  return { runId: r.id, taskId };
}
/** Ends a run left open by a test so later passes do not see it. */
const closeOut = (runId: string) =>
  db.su.query(
    `UPDATE agent_runs SET state = 'failed', outcome = 'failed', ended_at = now(),
            failure_reason = 'test cleanup' WHERE id = $1 AND state IN ('queued','running')`,
    [runId],
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'outcome-tenant');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  bobTenant = await createTenant(bob, 'outcome-other');
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'builder',
          name: 'Builder',
          roleTitle: 'Engineer',
          instructions: 'Build it.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 120_000);

afterAll(async () => {
  for (const id of workflows)
    await wf(id)
      .terminate('test cleanup')
      .catch(() => undefined);
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('a workflow terminated after its first recorded activity', () => {
  let runId: string;
  let taskId: string;

  it('fails the run with the observed reason, keeping what it recorded', async () => {
    // Step 1 answers (recorded usage), step 2 hangs: the workflow is terminated during it.
    model = new ScriptedModel((step) =>
      step === 0
        ? { toolCalls: [call('task_details')], promptTokens: 120, completionTokens: 30 }
        : { content: 'late', delayMs: 8_000 },
    );
    taskId = await readyTask('Terminated midway');
    runId = (await startRun(taskId)).id;
    await hasEvent(runId, 'MODEL_COMPLETED');
    await hasEvent(runId, 'MODEL_REQUESTED', 2);
    const before = await eventsOf(runId);
    await wf(runId).terminate('operator terminated the workflow');
    expect((await run(runId)).state).toBe('running');

    // Not due yet: the first look waits for its delay after the hand-off.
    expect((await reconciler().runOnce()).claimed).toBe(0);
    const pass = await reconciler().runOnce({ firstCheckAfterSeconds: 0 });
    expect(pass).toMatchObject({ claimed: 1, recovered: 1 });

    const r = await run(runId);
    expect(r).toMatchObject({ state: 'failed', outcome: 'failed' });
    expect(r.failureReason).toMatch(
      /was terminated by the execution service at .* before the run recorded an outcome/,
    );
    expect(r.usage).toMatchObject({ steps: 1, promptTokens: 120, completionTokens: 30 });
    const after = await eventsOf(runId);
    // Every event recorded before stays; exactly one terminal event, from the recovery.
    expect(after.slice(0, before.length)).toEqual(before);
    const terminal = await terminalEvents(runId);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.type).toBe('RUN_FAILED');
    expect(terminal[0]!.payload).toMatchObject({
      outcome: 'failed',
      recovered: true,
      workflowStatus: 'TERMINATED',
      usage: { steps: 1, promptTokens: 120 },
      unsettledCalls: 0,
    });
    const t = await task(taskId);
    expect(t.state).toBe('failed');
    const moved = (
      await db.su.query<{ actor_type: string; to_state: string; run_id: string }>(
        `SELECT actor_type, to_state, run_id FROM task_transitions
          WHERE task_id = $1 AND from_state = 'running' ORDER BY created_at`,
        [taskId],
      )
    ).rows;
    expect(moved).toEqual([{ actor_type: 'service', to_state: 'failed', run_id: runId }]);
    const audit = (
      await db.su.query<{ actor_type: string }>(
        `SELECT actor_type FROM audit_events WHERE resource_id = $1 AND action = 'agent_run.outcome_recovered'`,
        [runId],
      )
    ).rows;
    expect(audit).toEqual([{ actor_type: 'service' }]);
    const outbox = (
      await db.su.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AgentRunFinished'`,
        [runId],
      )
    ).rows;
    expect(outbox).toHaveLength(1);
    expect(outbox[0]!.payload).toMatchObject({ outcome: 'failed', recovered: true, taskId });

    const check = RunOutcomeCheck.parse(
      await compareApiRead(migrated.get(alice)!, alice, `/v1/agent-runs/${runId}/outcome-check`, h),
    );
    expect(check).toMatchObject({ state: 'recovered', workflowStatus: 'TERMINATED', checks: 1 });
    expect(check.nextCheckAt).toBeNull();
    // Nothing is claimed again, and the recovery never started a replacement workflow.
    expect((await reconciler().runOnce({ firstCheckAfterSeconds: 0 })).claimed).toBe(0);
    expect((await wf(runId).describe()).status.name).toBe('TERMINATED');
    const runs = (
      await db.su.query<{ n: string }>('SELECT count(*) AS n FROM agent_runs WHERE task_id = $1', [
        taskId,
      ])
    ).rows[0]!.n;
    expect(Number(runs)).toBe(1);
  });

  it('the ordinary retry starts a distinct run that finishes normally', async () => {
    model = new ScriptedModel(() => ({ content: 'done now' }));
    const t = await task(taskId);
    await alice
      .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'retry' }, ifm(t.version))
      .expect(200);
    const retry = await startRun(taskId);
    expect(retry.id).not.toBe(runId);
    const done = (await waitForRun(
      alice,
      tenant,
      retry.id,
      (x) => x.state === 'succeeded',
    )) as RunView;
    expect(done.outcome).toBe('completed_unverified');
    expect((await task(taskId)).state).toBe('in_review');
    // The recovered run is untouched by the retry.
    expect((await run(runId)).state).toBe('failed');
    expect(await terminalEvents(runId)).toHaveLength(1);
  });

  it('is readable by members and auditors only in its own tenant', async () => {
    await migrated.get(dave)!.get(`/v1/agent-runs/${runId}/outcome-check`, h).expect(200);
    await migrated.get(carol)!.get(`/v1/agent-runs/${runId}/outcome-check`, h).expect(200);
    // Another tenant (and a non-member using this tenant's header) never sees it.
    await migrated
      .get(bob)!
      .get(`/v1/agent-runs/${runId}/outcome-check`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    await migrated.get(bob)!.get(`/v1/agent-runs/${runId}/outcome-check`, h).expect(404);
    const other = await withTenantTx(
      api.deps.db,
      { tenantId: bobTenant, userId: (await bob.get('/v1/me').expect(200)).body.id },
      (trx) => trx.selectFrom('run_outcome_checks').select('run_id').execute(),
    );
    expect(other).toEqual([]);
  });

  it('only the service principal may write checks or close holds', async () => {
    const scope = { tenantId: tenant, userId: ids.alice! };
    await expect(
      withTenantTx(api.deps.db, scope, (trx) =>
        trx
          .updateTable('run_outcome_checks')
          .set({ state: 'watching' })
          .where('run_id', '=', runId)
          .execute(),
      ),
    ).resolves.toEqual([expect.objectContaining({ numUpdatedRows: 0n })]);
    await expect(
      withTenantTx(api.deps.db, scope, (trx) =>
        trx
          .insertInto('run_outcome_checks')
          .values({
            tenant_id: tenant,
            company_id: p.company,
            task_id: taskId,
            run_id: runId,
            state: 'watching',
          })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenantTx(api.deps.db, scope, (trx) =>
        trx
          .selectNoFrom((eb) =>
            eb.fn('auth.model_spend_close_abandoned_run', [eb.val(runId), eb.val('x')]).as('r'),
          )
          .execute(),
      ),
    ).rejects.toThrow(/service principal is required/);
    // A recovered check is final.
    await expect(
      db.su.query(`UPDATE run_outcome_checks SET state = 'watching' WHERE run_id = $1`, [runId]),
    ).rejects.toThrow(/a recovered run outcome is final/);
  });
});

describe('a healthy long-running workflow', () => {
  it('stays running and is looked at again later', async () => {
    model = new ScriptedModel(() => ({ content: 'slow', delayMs: 15_000 }));
    const taskId = await readyTask('Long running');
    const r = await startRun(taskId);
    await hasEvent(r.id, 'MODEL_REQUESTED');
    expect(await reconciler().reconcileRun(tenant, r.id)).toBe('running');
    expect((await run(r.id)).state).toBe('running');
    expect((await task(taskId)).state).toBe('running');
    expect(await terminalEvents(r.id)).toHaveLength(0);
    const row = await checkRow(r.id);
    expect(row).toMatchObject({ state: 'watching', workflow_status: 'RUNNING', checks: 1 });
    expect(row!.next_check_at.getTime()).toBeGreaterThan(Date.now() + 60_000);
    // Watching means not due: a pass leaves it alone.
    expect((await reconciler().runOnce({ firstCheckAfterSeconds: 0 })).claimed).toBe(0);
    const check = RunOutcomeCheck.parse(
      await compareApiRead(migrated.get(alice)!, alice, `/v1/agent-runs/${r.id}/outcome-check`, h),
    );
    expect(check).toMatchObject({ state: 'watching', workflowStatus: 'RUNNING' });
    expect(check.nextCheckAt).not.toBeNull();
    // Its own finalization still works, and the check then reads as closed.
    const done = (await waitForRun(alice, tenant, r.id, (x) => x.state === 'succeeded')) as RunView;
    expect(done.outcome).toBe('completed_unverified');
    expect(await terminalEvents(r.id)).toHaveLength(1);
    expect(
      RunOutcomeCheck.parse(
        await compareApiRead(
          migrated.get(alice)!,
          alice,
          `/v1/agent-runs/${r.id}/outcome-check`,
          h,
        ),
      ),
    ).toMatchObject({ state: 'closed', nextCheckAt: null });
  });
});

describe('when the outcome cannot be known', () => {
  it('an unreachable execution service leaves the run open and the outcome unknown', async () => {
    const { runId, taskId } = await settledRun('Temporal down', 'terminated');
    const connection = Connection.lazy({ address: '127.0.0.1:1', connectTimeout: 1000 });
    const down = new RunOutcomeReconciler(
      api.deps.db,
      new Client({ connection, namespace: 'aicos' }),
      pino({ level: 'silent' }),
    );
    down.describeTimeoutMs = 3_000;
    // The client keeps retrying in the background; the reconciler stops waiting after its bound.
    expect(await down.reconcileRun(tenant, runId)).toBe('unknown');
    expect((await run(runId)).state).toBe('queued');
    expect((await task(taskId)).state).toBe('running');
    expect(await terminalEvents(runId)).toHaveLength(0);
    const check = RunOutcomeCheck.parse(
      await compareApiRead(migrated.get(alice)!, alice, `/v1/agent-runs/${runId}/outcome-check`, h),
    );
    expect(check).toMatchObject({ state: 'unknown', workflowStatus: 'UNREACHABLE', checks: 1 });
    expect(check.detail).toMatch(/could not be asked/);
    // Once Temporal answers, the terminated workflow is recovered as usual.
    expect(await reconciler().reconcileRun(tenant, runId)).toBe('recovered');
    expect((await run(runId)).state).toBe('failed');
    expect((await task(taskId)).state).toBe('failed');
    expect((await checkRow(runId))!.checks).toBe(2);
  });

  it('missing workflow history leaves the run open and the outcome unknown', async () => {
    const { runId, taskId } = await settledRun('History expired', 'missing');
    const pass = await reconciler().runOnce({ firstCheckAfterSeconds: 0 });
    expect(pass.unknown).toBeGreaterThanOrEqual(1);
    expect((await run(runId)).state).toBe('queued');
    expect((await task(taskId)).state).toBe('running');
    const row = await checkRow(runId);
    expect(row).toMatchObject({ state: 'unknown', workflow_status: 'NOT_FOUND' });
    expect(row!.next_check_at.getTime()).toBeGreaterThan(Date.now() + 30 * 60_000);
    const check = RunOutcomeCheck.parse(
      await compareApiRead(migrated.get(alice)!, alice, `/v1/agent-runs/${runId}/outcome-check`, h),
    );
    expect(check.detail).toMatch(/no history of this workflow/);
    await reconciler().runOnce({ firstCheckAfterSeconds: 0 });
    expect((await checkRow(runId))!.checks).toBe(1);
    await closeOut(runId);
  });
});

describe('an unsettled paid call', () => {
  it('stays held in full (ambiguous) and is named in the failure', async () => {
    // Paid scripted route: every call is reserved first (ADR-0069); this one never answers in time.
    model = new ScriptedModel(() => ({ content: 'late', delayMs: 10_000 }), {
      promptPer1kMicros: 1000,
      completionPer1kMicros: 1000,
    });
    const taskId = await readyTask('Paid call in flight');
    const r = await startRun(taskId);
    await until(
      async () =>
        (
          await db.su.query(
            `SELECT 1 FROM model_spend_reservations WHERE agent_run_id = $1 AND state = 'held'`,
            [r.id],
          )
        ).rowCount === 1,
      'a held reservation',
    );
    await wf(r.id).terminate('operator terminated the workflow');
    expect(await reconciler().reconcileRun(tenant, r.id)).toBe('recovered');
    const holds = (
      await db.su.query<{ state: string; reserved_micros: string }>(
        `SELECT state, reserved_micros::text FROM model_spend_reservations WHERE agent_run_id = $1`,
        [r.id],
      )
    ).rows;
    expect(holds).toHaveLength(1);
    expect(holds[0]!.state).toBe('ambiguous');
    const ended = await run(r.id);
    expect(ended.state).toBe('failed');
    expect(ended.failureReason).toMatch(/1 model call was never settled and may have been sent/);
    const [terminal] = await terminalEvents(r.id);
    expect(terminal!.payload).toMatchObject({
      unsettledCalls: 1,
      unsettledMicros: Number(holds[0]!.reserved_micros),
    });
    expect((await task(taskId)).state).toBe('failed');
  });
});

describe('races and stale runs', () => {
  it('two reconcilers and a late worker finalization record exactly one terminal event', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
    const acts = createActivities({
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor: modelRegistry('http://127.0.0.1:9'),
      log: pino({ level: 'silent' }),
    } as Parameters<typeof createActivities>[0]);
    const tally = { reconciler: 0, worker: 0 };
    try {
      for (let i = 0; i < 4; i += 1) {
        const { runId, taskId } = await settledRun(`Race ${i}`, 'terminated');
        const token = signEnvelope(
          { runId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
          TEST_ENVELOPE_KEY,
        );
        const late = () =>
          acts.finishRun({
            token,
            seq: 40,
            outcome: 'completed_unverified',
            usage: { steps: 1, toolCalls: 0, promptTokens: 10, completionTokens: 5, costMicros: 0 },
            output: 'late answer',
          });
        const results = await Promise.all([
          reconciler().reconcileRun(tenant, runId),
          i % 2 ? late() : reconciler().reconcileRun(tenant, runId),
          i % 2 ? reconciler().reconcileRun(tenant, runId) : late(),
        ]);
        const terminal = await terminalEvents(runId);
        expect(terminal).toHaveLength(1);
        const r = await run(runId);
        const recovered = results.filter((x) => x === 'recovered').length;
        if (r.state === 'failed') {
          tally.reconciler += 1;
          expect(recovered).toBe(1);
          expect(terminal[0]!.type).toBe('RUN_FAILED');
          expect((await task(taskId)).state).toBe('failed');
        } else {
          tally.worker += 1;
          expect(r.state).toBe('succeeded');
          expect(recovered).toBe(0);
          expect(terminal[0]!.type).toBe('RUN_COMPLETED');
          expect((await task(taskId)).state).toBe('in_review');
        }
        // One transition out of running, whoever won.
        const moves = (
          await db.su.query(
            `SELECT 1 FROM task_transitions WHERE task_id = $1 AND from_state = 'running'`,
            [taskId],
          )
        ).rowCount;
        expect(moves).toBe(1);
        // The database refuses a second terminal event outright.
        await expect(
          db.su.query(
            `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type)
             SELECT tenant_id, company_id, id, 999, 'RUN_FAILED' FROM agent_runs WHERE id = $1`,
            [runId],
          ),
        ).rejects.toThrow(/already has a terminal event/);
      }
    } finally {
      await wdb.destroy();
    }
    expect(tally.reconciler + tally.worker).toBe(4);
  });

  it('an old run whose task has since acquired a newer run ends without moving the task', async () => {
    const { runId, taskId } = await settledRun('Superseded', 'terminated');
    // A newer run of the same task (already ended: one live run per task).
    const cols = (
      await db.su.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'agent_runs' ORDER BY ordinal_position`,
      )
    ).rows.map((c) => c.column_name);
    const override: Record<string, string> = {
      id: 'gen_random_uuid()',
      workflow_id: `'agent-run-newer-' || gen_random_uuid()::text`,
      state: `'failed'`,
      outcome: `'dispatch_failed'`,
      ended_at: `now() + interval '1 second'`,
      created_at: `now() + interval '1 second'`,
      failure_reason: `'newer run'`,
    };
    await db.su.query(
      `INSERT INTO agent_runs (${cols.join(', ')})
       SELECT ${cols.map((c) => override[c] ?? c).join(', ')} FROM agent_runs WHERE id = $1`,
      [runId],
    );
    expect(await reconciler().reconcileRun(tenant, runId)).toBe('recovered');
    expect((await run(runId)).state).toBe('failed');
    expect(await terminalEvents(runId)).toHaveLength(1);
    expect((await task(taskId)).state).toBe('running');
    const moves = (
      await db.su.query(
        `SELECT 1 FROM task_transitions WHERE task_id = $1 AND from_state = 'running'`,
        [taskId],
      )
    ).rowCount;
    expect(moves).toBe(0);
  });

  it('a run whose task moved on ends without moving the task back', async () => {
    const { runId, taskId } = await settledRun('Moved on', 'terminated');
    await db.su.query(`UPDATE tasks SET state = 'blocked' WHERE id = $1`, [taskId]);
    expect(await reconciler().reconcileRun(tenant, runId)).toBe('recovered');
    expect((await run(runId)).state).toBe('failed');
    expect((await task(taskId)).state).toBe('blocked');
  });

  it('a lease is exclusive: a concurrent pass claims nothing it already holds', async () => {
    const { runId } = await settledRun('Leased', 'missing');
    await Promise.all([
      reconciler().runOnce({ firstCheckAfterSeconds: 0 }),
      reconciler().runOnce({ firstCheckAfterSeconds: 0 }),
      reconciler().runOnce({ firstCheckAfterSeconds: 0 }),
    ]);
    // Each claim of the run is one check: three concurrent passes looked at it once.
    expect((await checkRow(runId))!.checks).toBe(1);
    await closeOut(runId);
  });
});
