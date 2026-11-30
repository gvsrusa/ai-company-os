import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import {
  InvitationCreated,
  RunAbandonment,
  RunAbandonmentReview,
  RunOutcomeCheck,
  Task,
} from '@aicos/contracts';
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
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0097: an owner closes a fenced run whose outcome is unknown. Real PostgreSQL with RLS, real
 * Keycloak users, real Temporal and the real worker (run-bound role). "History missing" is the
 * execution service answering WorkflowNotFoundError for the run's workflow (a reconciler whose
 * client sees an expired history; the real workflow may still be running behind it, which is
 * exactly the case where late evidence arrives) or a dispatch settled as started whose workflow
 * never existed. "Unreachable" is a real client pointed at a closed port.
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
const taskQueue = `test-abandon-${randomUUID()}`;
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
/** A reconciler whose execution service has no history of any workflow (retention expired). */
const expired = () =>
  new RunOutcomeReconciler(
    api.deps.db,
    {
      workflow: {
        getHandle: (id: string) => ({
          describe: () => Promise.reject(new WorkflowNotFoundError('not found', id, undefined)),
        }),
      },
    } as unknown as Pick<Client, 'workflow'>,
    pino({ level: 'silent' }),
  );
/** A reconciler whose execution service cannot be reached. */
function unreachable() {
  const r = new RunOutcomeReconciler(
    api.deps.db,
    new Client({
      connection: Connection.lazy({ address: '127.0.0.1:1', connectTimeout: 1000 }),
      namespace: 'aicos',
    }),
    pino({ level: 'silent' }),
  );
  r.describeTimeoutMs = 2_000;
  return r;
}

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
interface RunView {
  id: string;
  state: string;
  outcome: string | null;
  failureReason: string | null;
  usage: Record<string, number>;
}
const run = async (id: string) =>
  (await alice.get(`/v1/agent-runs/${id}`, h).expect(200)).body as RunView;
const task = async (id: string) =>
  (
    await db.su.query<{ state: string; version: number }>(
      'SELECT state, version FROM tasks WHERE id = $1',
      [id],
    )
  ).rows[0]!;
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
const decisions = async (runId: string) =>
  (await db.su.query('SELECT * FROM run_abandonments WHERE run_id = $1', [runId])).rows;
const audits = async (runId: string) =>
  (
    await db.su.query<{
      actor_type: string;
      actor_id: string;
      event_metadata: Record<string, unknown>;
    }>(
      `SELECT actor_type, actor_id, event_metadata FROM audit_events
        WHERE resource_id = $1 AND action = 'agent_run.abandoned'`,
      [runId],
    )
  ).rows;
const moves = async (taskId: string) =>
  (
    await db.su.query<{ actor_type: string; to_state: string; run_id: string }>(
      `SELECT actor_type, to_state, run_id FROM task_transitions
        WHERE task_id = $1 AND from_state = 'running' ORDER BY created_at`,
      [taskId],
    )
  ).rows;
const holdsOf = async (runId: string) =>
  (
    await db.su.query<{ state: string; reserved_micros: string; settled_micros: string | null }>(
      `SELECT state, reserved_micros::text, settled_micros::text FROM model_spend_reservations
        WHERE agent_run_id = $1 ORDER BY created_at`,
      [runId],
    )
  ).rows;
async function until(f: () => Promise<boolean>, what: string, timeoutMs = 40_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const review = async (c: ApiClient, runId: string) =>
  RunAbandonmentReview.parse(
    await compareApiRead(migrated.get(c)!, c, `/v1/agent-runs/${runId}/abandonment`, h),
  );
const abandon = (c: ApiClient, runId: string, checkRevision: number, extra: object = {}) =>
  migrated
    .get(c)!
    .post(
      `/v1/agent-runs/${runId}/abandon`,
      { runId, checkRevision, reason: 'Temporal history expired; work is lost.', ...extra },
      h,
    );

/** A committed run whose hand-off is settled as started; no workflow was ever started for it. */
async function settledRun(title: string) {
  const taskId = await readyTask(title);
  const c = ctx();
  const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
    runtime().createRun(trx, c, taskId, agentId),
  );
  await db.su.query(
    `UPDATE run_dispatches SET state = 'started', settled_at = now() - interval '1 hour' WHERE run_id = $1`,
    [r.id],
  );
  return { runId: r.id, taskId };
}
/** Unknown outcome (missing history), cancellation committed (not delivered): closable. */
async function closable(title: string) {
  const s = await settledRun(title);
  expect(await expired().reconcileRun(tenant, s.runId)).toBe('unknown');
  await runtime().requestCancellation(ctx(), s.runId);
  const rv = await review(alice, s.runId);
  expect(rv.eligible).toBe(true);
  return { ...s, revision: rv.observation!.revision };
}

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
  tenant = await createTenant(alice, 'abandon-tenant');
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
  bobTenant = await createTenant(bob, 'abandon-other');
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

describe('closing a fenced run whose history is missing, with a paid call outstanding', () => {
  let runId: string;
  let taskId: string;

  it('records one terminal event, one decision, an ambiguous hold and keeps late evidence', async () => {
    // A paid call that is in flight (authorized, held) when the history goes missing.
    model = new ScriptedModel(() => ({ content: 'late answer', delayMs: 6_000 }), {
      promptPer1kMicros: 1000,
      completionPer1kMicros: 1000,
    });
    taskId = await readyTask('Paid call, history gone');
    runId = (
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body as RunView
    ).id;
    workflows.push(runId);
    await until(
      async () => (await holdsOf(runId)).some((x) => x.state === 'held'),
      'a held reservation',
    );
    expect(await expired().reconcileRun(tenant, runId)).toBe('unknown');

    // Not fenced yet: refused, and the review says why.
    let rv = await review(alice, runId);
    expect(rv).toMatchObject({ eligible: false, blockers: ['not_fenced'], cancellation: null });
    const r0 = await abandon(alice, runId, rv.observation!.revision).expect(409);
    expect(r0.body.code).toBe('run_cancellation_required');

    // The fence commits (the delivery is not made: the execution service "has no history").
    await runtime().requestCancellation(ctx(), runId);
    rv = await review(alice, runId);
    expect(rv).toMatchObject({
      runState: 'running',
      eligible: true,
      blockers: [],
      observation: { state: 'unknown', workflowStatus: 'NOT_FOUND', checks: 1 },
      cancellation: { requestedBy: ids.alice, delivery: 'pending' },
      effects: { modelCalls: 1, toolEffects: 0, publications: 0 },
      unsettled: { calls: 1 },
      abandonment: null,
    });
    expect(rv.unsettled.micros).toBeGreaterThan(0);
    expect(rv.observation!.detail).toMatch(/no history of this workflow/);
    // Members and auditors read the review; only an owner may close.
    expect((await review(dave, runId)).blockers).toEqual(['not_owner']);
    expect((await review(carol, runId)).eligible).toBe(false);

    const res = await abandon(alice, runId, rv.observation!.revision).expect(200);
    const decision = RunAbandonment.parse(res.body);
    expect(decision).toMatchObject({
      runId,
      decidedBy: ids.alice,
      reason: 'Temporal history expired; work is lost.',
      checkRevision: rv.observation!.revision,
      workflowStatus: 'NOT_FOUND',
      unsettledCalls: 1,
      unsettledMicros: rv.unsettled.micros,
    });

    const r = await run(runId);
    expect(r).toMatchObject({ state: 'failed', outcome: 'failed' });
    expect(r.failureReason).toMatch(/^Closed by an owner while its outcome was unknown/);
    expect(r.failureReason).toMatch(/nothing was undone/);
    expect(r.failureReason).toMatch(/1 model call was never settled and may have been sent/);
    expect(r.failureReason).toMatch(/Retry the task to start a new run\.$/);
    const terminal = await terminalEvents(runId);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.payload).toMatchObject({
      outcome: 'failed',
      abandoned: true,
      decidedBy: ids.alice,
      workflowStatus: 'NOT_FOUND',
      unsettledCalls: 1,
    });
    expect(await decisions(runId)).toHaveLength(1);
    const audit = await audits(runId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_type: 'human',
      actor_id: ids.alice,
      event_metadata: { remoteOutcome: 'unknown', workflowStatus: 'NOT_FOUND', unsettledCalls: 1 },
    });
    expect((await holdsOf(runId)).map((x) => x.state)).toEqual(['ambiguous']);
    expect((await task(taskId)).state).toBe('failed');
    expect(await moves(taskId)).toEqual([
      { actor_type: 'human', to_state: 'failed', run_id: runId },
    ]);

    // The observation stays unknown; the decision is shown beside it, and nothing re-checks it.
    const check = RunOutcomeCheck.parse(
      await compareApiRead(migrated.get(alice)!, alice, `/v1/agent-runs/${runId}/outcome-check`, h),
    );
    expect(check).toMatchObject({
      state: 'abandoned',
      workflowStatus: 'NOT_FOUND',
      nextCheckAt: null,
      abandonment: { decidedBy: ids.alice, checkRevision: decision.checkRevision },
    });
    expect(await expired().reconcileRun(tenant, runId)).toBe('skipped');
    expect((await reconciler().runOnce({ firstCheckAfterSeconds: 0 })).claimed).toBe(0);
    // A second closure is refused.
    expect((await abandon(alice, runId, check.revision).expect(409)).body.code).toBe('conflict');

    // The call authorized before the fence answers late: its evidence and measured cost are kept,
    // and the late worker records no second outcome.
    await until(
      async () => (await eventsOf(runId)).some((e) => e.type === 'MODEL_COMPLETED'),
      'the late MODEL_COMPLETED',
    );
    await until(async () => (await holdsOf(runId))[0]!.state === 'settled', 'the late settlement');
    await until(
      async () => (await wf(runId).describe()).status.name !== 'RUNNING',
      'the workflow to stop',
    );
    expect(await terminalEvents(runId)).toHaveLength(1);
    expect((await run(runId)).state).toBe('failed');
    expect((await task(taskId)).state).toBe('failed');
  });

  it('the retry is a distinct run with a new id that finishes normally', async () => {
    model = new ScriptedModel(() => ({ content: 'done now' }));
    const t = await task(taskId);
    await alice
      .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'retry' }, ifm(t.version))
      .expect(200);
    const retry = (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202))
      .body as RunView;
    workflows.push(retry.id);
    expect(retry.id).not.toBe(runId);
    const done = (await waitForRun(
      alice,
      tenant,
      retry.id,
      (x) => x.state === 'succeeded',
    )) as RunView;
    expect(done.outcome).toBe('completed_unverified');
    expect((await task(taskId)).state).toBe('in_review');
    expect((await run(runId)).state).toBe('failed');
    expect(await terminalEvents(runId)).toHaveLength(1);
  });
});

describe('refusals', () => {
  it('a healthy watched run cannot be closed, even fenced', async () => {
    model = new ScriptedModel(() => ({ content: 'slow', delayMs: 4_000 }));
    const taskId = await readyTask('Healthy');
    const r = (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202))
      .body as RunView;
    workflows.push(r.id);
    await until(
      async () => (await eventsOf(r.id)).some((e) => e.type === 'MODEL_REQUESTED'),
      'the first model call',
    );
    expect(await reconciler().reconcileRun(tenant, r.id)).toBe('running');
    await runtime().requestCancellation(ctx(), r.id);
    const rv = await review(alice, r.id);
    expect(rv.blockers).toEqual(['outcome_not_unknown']);
    expect((await abandon(alice, r.id, rv.observation!.revision).expect(409)).body.code).toBe(
      'run_outcome_not_unknown',
    );
    expect(await decisions(r.id)).toHaveLength(0);
    // The fenced run stops by itself, cancelled.
    const ended = (await waitForRun(
      alice,
      tenant,
      r.id,
      (x) => x.state === 'cancelled',
    )) as RunView;
    expect(ended.state).toBe('cancelled');
  });

  it('an unknown run not yet checked or not fenced cannot be closed', async () => {
    const fresh = await settledRun('Not checked');
    await runtime().requestCancellation(ctx(), fresh.runId);
    expect((await abandon(alice, fresh.runId, 1).expect(409)).body.code).toBe(
      'run_outcome_not_unknown',
    );
    const unfenced = await settledRun('Not fenced');
    expect(await unreachable().reconcileRun(tenant, unfenced.runId)).toBe('unknown');
    const rv = await review(alice, unfenced.runId);
    expect(rv.observation).toMatchObject({ workflowStatus: 'UNREACHABLE' });
    expect(
      (await abandon(alice, unfenced.runId, rv.observation!.revision).expect(409)).body.code,
    ).toBe('run_cancellation_required');
    for (const id of [fresh.runId, unfenced.runId]) {
      expect((await run(id)).state).toBe('queued');
      expect(await terminalEvents(id)).toHaveLength(0);
    }
  });

  it('a stale confirmation (a newer check, or another run) is refused', async () => {
    const c = await closable('Stale');
    // The platform looks again meanwhile: the revision moves.
    expect(await expired().reconcileRun(tenant, c.runId)).toBe('unknown');
    const res = await abandon(alice, c.runId, c.revision).expect(412);
    expect(res.body.code).toBe('precondition_failed');
    const other = await settledRun('Other');
    await migrated
      .get(alice)!
      .post(
        `/v1/agent-runs/${c.runId}/abandon`,
        { runId: other.runId, checkRevision: c.revision + 1, reason: 'wrong run' },
        h,
      )
      .expect(412);
    await abandon(alice, c.runId, c.revision + 1, { reason: '   ' }).expect(400);
    expect((await run(c.runId)).state).toBe('queued');
    expect(await decisions(c.runId)).toHaveLength(0);
    // The current revision is accepted.
    await abandon(alice, c.runId, c.revision + 1).expect(200);
    expect(await terminalEvents(c.runId)).toHaveLength(1);
  });

  it('a non-owner and another tenant are refused; the database refuses direct writes', async () => {
    const c = await closable('Roles');
    await abandon(dave, c.runId, c.revision).expect(403);
    await abandon(carol, c.runId, c.revision).expect(403);
    await abandon(bob, c.runId, c.revision).expect(404);
    await migrated
      .get(bob)!
      .post(
        `/v1/agent-runs/${c.runId}/abandon`,
        { runId: c.runId, checkRevision: c.revision, reason: 'x' },
        { 'X-Tenant-Id': bobTenant },
      )
      .expect(404);
    await migrated
      .get(bob)!
      .get(`/v1/agent-runs/${c.runId}/abandonment`, { 'X-Tenant-Id': bobTenant })
      .expect(404);
    // RLS, below the route: a member cannot record a decision or close the check, and an owner
    // cannot record one for a run that is still live.
    const row = {
      tenant_id: tenant,
      company_id: p.company,
      task_id: c.taskId,
      run_id: c.runId,
      reason: 'direct',
      check_revision: c.revision,
      workflow_status: 'NOT_FOUND' as const,
      last_checked_at: null,
      cancel_requested_at: new Date(),
      unsettled_calls: 0,
      unsettled_micros: 0,
    };
    const daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
    await expect(
      withTenantTx(api.deps.db, { tenantId: tenant, userId: daveId }, (trx) =>
        trx
          .insertInto('run_abandonments')
          .values({ ...row, decided_by: daveId })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenantTx(api.deps.db, { tenantId: tenant, userId: ids.alice! }, (trx) =>
        trx
          .insertInto('run_abandonments')
          .values({ ...row, decided_by: ids.alice! })
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenantTx(api.deps.db, { tenantId: tenant, userId: ids.alice! }, (trx) =>
        trx
          .updateTable('run_outcome_checks')
          .set({ state: 'abandoned' })
          .where('run_id', '=', c.runId)
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withTenantTx(api.deps.db, { tenantId: tenant, userId: ids.alice! }, (trx) =>
        trx
          .selectNoFrom((eb) =>
            eb.fn('auth.model_spend_close_abandoned_run', [eb.val(c.runId), eb.val('x')]).as('r'),
          )
          .execute(),
      ),
    ).rejects.toThrow(/service principal is required/);
    expect((await run(c.runId)).state).toBe('queued');
    // The owner closes it; the decision is immutable.
    await abandon(alice, c.runId, c.revision).expect(200);
    await expect(
      db.su.query(`UPDATE run_abandonments SET reason = 'changed' WHERE run_id = $1`, [c.runId]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`UPDATE run_outcome_checks SET state = 'unknown' WHERE run_id = $1`, [c.runId]),
    ).rejects.toThrow(/an abandoned run outcome is final/);
  });
});

describe('races and stale runs', () => {
  it('closure against a late worker finalization records exactly one outcome', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
    const acts = createActivities({
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor: modelRegistry('http://127.0.0.1:9'),
      log: pino({ level: 'silent' }),
    } as Parameters<typeof createActivities>[0]);
    const tally = { closure: 0, worker: 0 };
    try {
      for (let i = 0; i < 4; i += 1) {
        const c = await closable(`Race worker ${i}`);
        const token = signEnvelope(
          { runId: c.runId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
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
        const close = () => abandon(alice, c.runId, c.revision).then((r) => r.status);
        const [a, b] = await Promise.all(i % 2 ? [close(), late()] : [late(), close()]);
        const status = (i % 2 ? a : b) as number;
        expect(await terminalEvents(c.runId)).toHaveLength(1);
        expect((await moves(c.taskId)).length).toBeLessThanOrEqual(1);
        const r = await run(c.runId);
        if (status === 200) {
          tally.closure += 1;
          expect(r.state).toBe('failed');
          expect(await decisions(c.runId)).toHaveLength(1);
        } else {
          tally.worker += 1;
          expect(status).toBe(409);
          // The cancellation committed first, so the late worker records cancelled.
          expect(r.state).toBe('cancelled');
          expect(await decisions(c.runId)).toHaveLength(0);
        }
      }
    } finally {
      await wdb.destroy();
    }
    expect(tally.closure + tally.worker).toBe(4);
  });

  it('closure against a reconciler that finds the workflow ended records exactly one outcome', async () => {
    for (let i = 0; i < 4; i += 1) {
      const s = await settledRun(`Race reconciler ${i}`);
      // The real workflow id, then terminated: Temporal now knows it ended.
      await api.deps.temporal.workflow.start('agentRun', {
        taskQueue: `nobody-${randomUUID()}`,
        workflowId: `agent-run-${s.runId}`,
        args: ['not-a-token'],
      });
      workflows.push(s.runId);
      await wf(s.runId).terminate('test: ended');
      // Seen as unknown while the service was down, then fenced and reviewed.
      expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
      await runtime().requestCancellation(ctx(), s.runId);
      const rev = (await review(alice, s.runId)).observation!.revision;
      const close = () => abandon(alice, s.runId, rev).then((r) => r.status);
      const recover = () => reconciler().reconcileRun(tenant, s.runId);
      const [a, b] = await Promise.all(i % 2 ? [close(), recover()] : [recover(), close()]);
      const status = (i % 2 ? a : b) as number;
      const verdict = (i % 2 ? b : a) as string;
      expect(await terminalEvents(s.runId)).toHaveLength(1);
      if (status === 200) {
        expect(verdict).toBe('skipped');
        expect((await run(s.runId)).state).toBe('failed');
        expect(
          RunOutcomeCheck.parse(
            await compareApiRead(
              migrated.get(alice)!,
              alice,
              `/v1/agent-runs/${s.runId}/outcome-check`,
              h,
            ),
          ).state,
        ).toBe('abandoned');
      } else {
        expect(verdict).toBe('recovered');
        expect([409, 412]).toContain(status);
        expect(await decisions(s.runId)).toHaveLength(0);
      }
      expect((await moves(s.taskId)).length).toBe(1);
    }
  });

  it.each([false, true])(
    'an older run ends without moving the newer run’s task (equal timestamps %s)',
    async (tied) => {
      const c = await closable('Superseded');
      const cols = (
        await db.su.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'agent_runs' ORDER BY ordinal_position`,
        )
      ).rows.map((x) => x.column_name);
      const override: Record<string, string> = {
        id: tied ? "'ffffffff-ffff-4fff-bfff-ffffffffffff'::uuid" : 'gen_random_uuid()',
        workflow_id: `'agent-run-newer-' || gen_random_uuid()::text`,
        state: `'failed'`,
        outcome: `'dispatch_failed'`,
        ended_at: `now() + interval '1 second'`,
        created_at: tied ? 'created_at' : `now() + interval '1 second'`,
        failure_reason: `'newer run'`,
        cancel_requested_at: 'NULL',
        cancel_requested_by: 'NULL',
      };
      await db.su.query(
        `INSERT INTO agent_runs (${cols.join(', ')})
       SELECT ${cols.map((x) => override[x] ?? x).join(', ')} FROM agent_runs WHERE id = $1`,
        [c.runId],
      );
      await abandon(alice, c.runId, c.revision).expect(200);
      expect((await run(c.runId)).state).toBe('failed');
      expect(await terminalEvents(c.runId)).toHaveLength(1);
      expect((await task(c.taskId)).state).toBe('running');
      expect(await moves(c.taskId)).toEqual([]);
      expect((await audits(c.runId))[0]!.event_metadata).toMatchObject({ taskMoved: false });
    },
  );

  it('a run whose task moved on ends without moving the task back', async () => {
    const c = await closable('Moved on');
    await db.su.query(`UPDATE tasks SET state = 'blocked' WHERE id = $1`, [c.taskId]);
    await abandon(alice, c.runId, c.revision).expect(200);
    expect((await run(c.runId)).state).toBe('failed');
    expect((await task(c.taskId)).state).toBe('blocked');
  });
});
