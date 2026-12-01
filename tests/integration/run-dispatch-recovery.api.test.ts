import { TEST_ENVELOPE_KEY } from '../support/env.js';
import { startRuntimeApi, type RuntimeApi } from '../support/runtime-api.js';
import { interruptAdmission } from '../support/temporal-rpc.js';
import { runNativeJob } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WorkflowNotFoundError } from '@temporalio/client';
import { verifyEnvelope } from '@aicos/agent-runtime';
import { Agent, AgentRun, InvitationCreated, RunIntent, Task, TaskDetail } from '@aicos/contracts';
import { withTenantTx } from '@aicos/database';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Committed runs are recovered after an API crash (ADR-0065). Real PostgreSQL, Keycloak tokens
 * and Temporal; no worker listens on the task queue, so a started workflow stays running and its
 * run stays queued. The test interrupts a disposable Rust listener after its admission commit and before
 * the execution service acknowledges the workflow start.
 */
let db: TestDatabase;
let api: RuntimeApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const started: string[] = [];
const taskQueue = `test-dispatch-${randomUUID()}`;
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const nativePass = (opts: Record<string, string> = {}) =>
  runNativeJob(db.runtimeUrl, 'reconcile-dispatches', {
    TEMPORAL_TASK_QUEUE: taskQueue,
    ...opts,
  });
const wf = (runId: string) => api.temporal.workflow.getHandle(`agent-run-${runId}`);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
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
/** The run-creation transaction commits; the process dies before the after-commit dispatch. */
async function crashAfterCommit(taskId: string) {
  const key = randomUUID();
  const path = '/v1/tasks/' + taskId + '/runs';
  const body = { agentId: agent.id };
  const headers = { ...h, 'Idempotency-Key': key };
  const workflow = await interruptAdmission(db, alice, path, body, headers, {
    TEMPORAL_TASK_QUEUE: taskQueue,
  });
  const id = workflow.slice('agent-run-'.length);
  started.push(id);
  return { id, replay: () => alice.post(path, body, headers).expect(202) };
}
const dispatchRow = async (runId: string) =>
  (
    await db.su.query<{ state: string; attempts: number; intent_id: string | null }>(
      'SELECT state, attempts, intent_id FROM run_dispatches WHERE run_id = $1',
      [runId],
    )
  ).rows[0];
const overdue = (runId: string) =>
  db.su.query(`UPDATE run_dispatches SET due_at = now() - interval '1 second' WHERE run_id = $1`, [
    runId,
  ]);
const runRow = async (runId: string) =>
  (
    await db.su.query<{ state: string; outcome: string | null }>(
      'SELECT state, outcome FROM agent_runs WHERE id = $1',
      [runId],
    )
  ).rows[0]!;
const audits = async (resourceId: string, like: string) =>
  (
    await db.su.query<{ action: string; actor_type: string }>(
      `SELECT action, actor_type FROM audit_events WHERE resource_id = $1 AND action LIKE $2 ORDER BY created_at`,
      [resourceId, like],
    )
  ).rows;
async function missing(runId: string) {
  try {
    await wf(runId).describe();
    return false;
  } catch (e) {
    if (e instanceof WorkflowNotFoundError) return true;
    throw e;
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRuntimeApi(db, taskQueue);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'dispatch-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.bob = await me(bob);
  agent = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'builder',
            name: 'Builder',
            roleTitle: 'Engineer',
            instructions: 'Build it.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.bobTenant = await createTenant(bob, 'dispatch-other');
}, 120_000);

afterAll(async () => {
  for (const id of started)
    await wf(id)
      .terminate('test cleanup')
      .catch(() => undefined);
  await api?.close();
  await db?.drop();
});

describe('the dispatch record', () => {
  it('is written with the run and settled by the normal after-commit dispatch', async () => {
    const t = await readyTask('Normal start');
    const run = AgentRun.parse(
      (await alice.post(`/v1/tasks/${t}/runs`, { agentId: agent.id }, h).expect(202)).body,
    );
    started.push(run.id);
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'started', attempts: 0 });
    expect((await wf(run.id).describe()).status.name).toBe('RUNNING');
    // Nothing is left for the reconciler, and a settled record is final.
    expect((await nativePass()).claimed).toBe(0);
    await expect(overdue(run.id)).rejects.toThrow(/a started run dispatch is final/);
  });

  it('is invisible to other tenants and to non-members', async () => {
    const t = await readyTask('Isolated start');
    const run = await crashAfterCommit(t);
    const seen = await withTenantTx(api.storage, { tenantId: tenant, userId: ids.bob! }, (trx) =>
      trx.selectFrom('run_dispatches').select('run_id').execute(),
    );
    expect(seen).toEqual([]);
    const other = await withTenantTx(
      api.storage,
      { tenantId: ids.bobTenant!, userId: ids.bob! },
      (trx) =>
        trx.selectFrom('run_dispatches').select('run_id').where('run_id', '=', run.id).execute(),
    );
    expect(other).toEqual([]);
    await bob.get(`/v1/agent-runs/${run.id}`, { 'X-Tenant-Id': ids.bobTenant! }).expect(404);
    // Recover it so it does not linger for later tests.
    await overdue(run.id);
    expect((await nativePass()).started).toBe(1);
  });
});

describe('recovery after a crash', () => {
  it('killed before the workflow start: the reconciler starts exactly one workflow', async () => {
    const t = await readyTask('Crash before start');
    const run = await crashAfterCommit(t);
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'pending' });
    expect(await missing(run.id)).toBe(true);
    // Not yet due: the after-commit dispatch has its grace period.
    expect((await nativePass()).claimed).toBe(0);

    await overdue(run.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    const first = await wf(run.id).describe();
    expect(first.status.name).toBe('RUNNING');
    const history = await wf(run.id).fetchHistory();
    const start = history.events?.[0]?.workflowExecutionStartedEventAttributes;
    expect(start?.taskQueue?.name).toBe(taskQueue + '-ledger-v1');
    const token = JSON.parse(Buffer.from(start?.input?.payloads?.[0]?.data ?? []).toString());
    expect(verifyEnvelope(token, TEST_ENVELOPE_KEY)).toMatchObject({
      runId: run.id,
      tenantId: tenant,
    });
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'started' });
    expect(await audits(run.id, 'agent_run.dispatch_%')).toEqual([
      { action: 'agent_run.dispatch_recovered', actor_type: 'service' },
    ]);
    // A late after-commit dispatch, and another pass, change nothing: still one execution.
    expect((await run.replay()).body.id).toBe(run.id);
    expect((await nativePass()).claimed).toBe(0);
    expect((await wf(run.id).describe()).runId).toBe(first.runId);
    expect(await runRow(run.id)).toMatchObject({ state: 'queued' });
    expect((await detail(t)).task.state).toBe('running');
  });

  it('keeps recovery pending when Temporal is unreachable, then starts the same run', async () => {
    const t = await readyTask('Interrupted workflow handoff');
    const run = await crashAfterCommit(t);
    await overdue(run.id);
    const pass = await nativePass({
      TEMPORAL_ADDRESS: '127.0.0.1:1',
    });
    expect(pass).toMatchObject({ claimed: 1, pending: 1 });
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'pending', attempts: 1 });
    expect(await missing(run.id)).toBe(true);
    expect((await nativePass()).claimed).toBe(0);
    await db.su.query(
      "UPDATE run_dispatches SET due_at = now() - interval '1 second', claimed_until = now() - interval '1 second' WHERE run_id = $1",
      [run.id],
    );
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    expect((await wf(run.id).describe()).status.name).toBe('RUNNING');
  });

  it('Temporal accepted but the API died before recording it: found running and settled', async () => {
    const t = await readyTask('Crash after accept');
    const run = await crashAfterCommit(t);
    const handle = await api.temporal.workflow.start('agentRun', {
      taskQueue,
      workflowId: `agent-run-${run.id}`,
      args: ['accepted-before-the-crash'],
    });
    await overdue(run.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, started: 1 });
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'started' });
    expect((await wf(run.id).describe()).runId).toBe(handle.firstExecutionRunId);
  });

  it('two dispatchers racing start one workflow and settle the record once', async () => {
    const t = await readyTask('Racing dispatchers');
    const run = await crashAfterCommit(t);
    await overdue(run.id);
    await Promise.all([run.replay(), nativePass(), run.replay()]);
    // Exactly one of them settled the record; the others found it settled.
    expect(
      (await wf(run.id).fetchHistory()).events?.filter(
        (e) => e.workflowExecutionStartedEventAttributes,
      ),
    ).toHaveLength(1);
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'started' });
    expect((await wf(run.id).describe()).status.name).toBe('RUNNING');
    expect(await runRow(run.id)).toMatchObject({ state: 'queued' });
  });

  it('a run cancelled during recovery is never started: it ends cancelled, the task is ready', async () => {
    const t = await readyTask('Cancelled while stranded');
    const run = await crashAfterCommit(t);
    await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    await overdue(run.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, refused: 1 });
    expect(await missing(run.id)).toBe(true);
    expect(await runRow(run.id)).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect(await dispatchRow(run.id)).toMatchObject({ state: 'refused' });
    const d = await detail(t);
    expect(d.task.state).toBe('ready');
    expect(d.transitions.at(-1)).toMatchObject({
      fromState: 'running',
      toState: 'ready',
      actorType: 'service',
      runId: run.id,
    });
  });

  it('settles a run intent from the confirmed hand-off exactly once', async () => {
    const w = await readyTask('Authorized ahead');
    const dep = Task.parse(
      (await alice.post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Before it' }, h))
        .body,
    );
    await dave
      .post(`/v1/tasks/${w}/dependencies`, { dependsOnTaskId: dep.id, reason: 'needs it' }, h)
      .expect(201);
    const v = (await detail(w)).task.version;
    const intent = RunIntent.parse(
      (
        await dave
          .put(
            `/v1/tasks/${w}/run-intent`,
            { agentId: agent.id, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
            ifm(v),
          )
          .expect(200)
      ).body,
    );
    // The clearance commits (the dependency is withdrawn) and the API dies before dispatching.
    const workflow = await interruptAdmission(
      db,
      alice,
      '/v1/tasks/' + dep.id + '/transitions',
      { to: 'cancelled', reason: 'withdrawn' },
      ifm(dep.version),
      { TEMPORAL_TASK_QUEUE: taskQueue },
    );
    const runId = workflow.slice('agent-run-'.length);
    started.push(runId);
    expect(await dispatchRow(runId)).toMatchObject({ state: 'pending', intent_id: intent.id });
    expect((await detail(w)).runIntent).toMatchObject({ id: intent.id, status: 'active', runId });

    await overdue(runId);
    await Promise.all([nativePass(), nativePass(), nativePass()]);
    expect((await detail(w)).runIntent).toMatchObject({ id: intent.id, status: 'consumed', runId });
    const consumed = (await audits(w, 'task.run_intent.%')).map((a) => a.action);
    expect(consumed).toEqual(['task.run_intent.authorized', 'task.run_intent.consumed']);
    const meta = await db.su.query<{ event_metadata: Record<string, unknown> }>(
      `SELECT event_metadata FROM audit_events WHERE resource_id = $1 AND action = 'task.run_intent.consumed'`,
      [w],
    );
    expect(meta.rows[0]!.event_metadata).toMatchObject({
      runId,
      authorizedBy: ids.dave,
      closedTaskId: dep.id,
    });
    expect((await wf(runId).describe()).status.name).toBe('RUNNING');
  });

  it('a stale refusal never resets the task of a later run to ready', async () => {
    const t = await readyTask('Later run stands');
    const a = await crashAfterCommit(t);
    // Run A ended without a workflow (its dispatch failed elsewhere) and B started since.
    await db.su.query(
      `UPDATE agent_runs SET state = 'failed', outcome = 'dispatch_failed', failure_reason = 'gone', ended_at = now() WHERE id = $1`,
      [a.id],
    );
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t]);
    const b = AgentRun.parse(
      (await alice.post(`/v1/tasks/${t}/runs`, { agentId: agent.id }, h).expect(202)).body,
    );
    started.push(b.id);
    await overdue(a.id);
    expect(await nativePass()).toMatchObject({ claimed: 1, refused: 1 });
    expect(await dispatchRow(a.id)).toMatchObject({ state: 'refused' });
    expect(await missing(a.id)).toBe(true);
    expect((await detail(t)).task.state).toBe('running');
    expect(await runRow(b.id)).toMatchObject({ state: 'queued' });
    expect(await dispatchRow(b.id)).toMatchObject({ state: 'started' });
  });
});
