import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import {
  InvitationCreated,
  RunAbandonmentReview,
  Task,
  WorkQueuePage,
  type WorkQueueItem,
} from '@aicos/contracts';
import type { z } from 'zod';
import { createDb, withTenantTx } from '@aicos/database';
import { signEnvelope } from '@aicos/agent-runtime';
import { createActivities } from '../../apps/worker/src/activities.js';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { RunOutcomeReconciler } from '../../apps/api/src/runtime/run-outcome.reconciler.js';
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
 * ADR-0104: a live run whose current outcome check is `unknown` is an owner's item in the work
 * queue, linking to the exact run, with when the outcome first became unknown, the latest check
 * and whether the cancellation fence is committed. One item per run however often it is checked;
 * a healthy observation, recovery, the run ending or an owner's closure removes it; reading it
 * cancels and closes nothing. Admins, auditors and other tenants' owners never get it. Real
 * PostgreSQL with RLS, Keycloak users, Temporal and the real worker; "unreachable" is a real
 * Temporal client pointed at a closed port.
 */
type Item = z.infer<typeof WorkQueueItem>;
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agentId: string;
const ids: Record<string, string> = {};
const workflows: string[] = [];
const taskQueue = `test-outcome-queue-${randomUUID()}`;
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

const queue = async (who: ApiClient, t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=run_outcome_unknown&limit=100`, { 'X-Tenant-Id': t })
        .expect(200)
    ).body,
  ).items;
const outcomeItems = async (who: ApiClient, runId: string, t = tenant): Promise<Item[]> =>
  (await queue(who, t)).filter((i) => i.kind === 'run_outcome_unknown' && i.record.id === runId);
const byKind = async (who: ApiClient) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=run_outcome_unknown`, h)
        .expect(200)
    ).body,
  ).items;
const check = async (runId: string) =>
  (
    await db.su.query<{
      state: string;
      revision: number;
      checks: number;
      unknown_since: Date | null;
      last_checked_at: Date | null;
    }>(
      `SELECT state, revision, checks, unknown_since, last_checked_at FROM run_outcome_checks WHERE run_id = $1`,
      [runId],
    )
  ).rows[0]!;
const runRow = async (id: string) =>
  (
    await db.su.query<{ state: string; cancel_requested_at: Date | null }>(
      'SELECT state, cancel_requested_at FROM agent_runs WHERE id = $1',
      [id],
    )
  ).rows[0]!;
const eventsOf = async (runId: string) =>
  (
    await db.su.query<{ type: string }>('SELECT type FROM run_events WHERE run_id = $1', [runId])
  ).rows.map((e) => e.type);
async function until(f: () => Promise<boolean>, what: string, timeoutMs = 40_000) {
  const end = Date.now() + timeoutMs;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}
const review = async (runId: string) =>
  RunAbandonmentReview.parse(
    (await alice.get(`/v1/agent-runs/${runId}/abandonment`, h).expect(200)).body,
  );
const abandon = (runId: string, checkRevision: number) =>
  alice.post(
    `/v1/agent-runs/${runId}/abandon`,
    { runId, checkRevision, reason: 'Execution service lost the run.' },
    h,
  );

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
/** Nobody but the tenant's owners is offered the item. */
async function onlyOwners(runId: string) {
  for (const who of [carol, dave]) expect(await outcomeItems(who, runId)).toEqual([]);
  expect(await byKind(carol)).toEqual([]);
  expect(await byKind(dave)).toEqual([]);
  expect(await outcomeItems(bob, runId, bobTenant)).toEqual([]);
  expect([403, 404]).toContain(
    (await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/work-queue`, h)).status,
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'outcome-queue');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  bobTenant = await createTenant(bob, 'outcome-queue-other');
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

describe('a dispatched run seen unreachable, then reachable', () => {
  it('appears once for owners, updates on rechecks, and leaves once the workflow is seen running', async () => {
    model = new ScriptedModel(() => ({ content: 'slow answer', delayMs: 20_000 }));
    const taskId = await readyTask('Unreachable then reachable');
    const runId = (
      (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body as {
        id: string;
      }
    ).id;
    workflows.push(runId);
    await until(async () => (await eventsOf(runId)).includes('MODEL_REQUESTED'), 'a model call');
    expect(await outcomeItems(alice, runId)).toEqual([]);

    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const first = await check(runId);
    expect(first.unknown_since).toEqual(first.last_checked_at);
    let items = await outcomeItems(alice, runId);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'run_outcome_unknown',
      approvalKind: null,
      record: { type: 'agent_run', id: runId, title: 'Unreachable then reachable' },
      actor: { type: 'role', role: 'owner' },
      runId,
      company: { id: p.company },
      project: { id: p.analyticsProject },
      link: { resource: 'run', id: runId, tab: null, anchor: 'outcome' },
      waitingSince: first.unknown_since!.toISOString(),
      outcome: {
        workflowStatus: 'UNREACHABLE',
        unknownSince: first.unknown_since!.toISOString(),
        lastCheckedAt: first.last_checked_at!.toISOString(),
        checks: 1,
        checkRevision: first.revision,
        fenced: false,
        cancelRequestedAt: null,
      },
    });
    expect(items[0]!.detail).toBe(
      'Whether this run finished is not known: the execution service could not be reached. The task stays running. Cancel the run first; once the cancellation is committed you can close it.',
    );
    await onlyOwners(runId);
    // The unfiltered queue holds it once too.
    const all = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?limit=100`, h)
          .expect(200)
      ).body,
    ).items.filter((i) => i.record.id === runId);
    expect(all.map((i) => i.kind)).toEqual(['run_outcome_unknown']);

    // Reading the queue cancelled, closed and checked nothing.
    expect(await runRow(runId)).toMatchObject({ state: 'running', cancel_requested_at: null });
    expect(await check(runId)).toEqual(first);

    // Repeated unknown checks: still one item, the same start, the newer check.
    await sleep(20);
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const second = await check(runId);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(second.unknown_since).toEqual(first.unknown_since);
    items = await outcomeItems(alice, runId);
    expect(items).toHaveLength(1);
    expect(items[0]!.outcome).toMatchObject({
      unknownSince: first.unknown_since!.toISOString(),
      lastCheckedAt: second.last_checked_at!.toISOString(),
      checks: 2,
      checkRevision: second.revision,
    });
    expect(items[0]!.waitingSince).toBe(first.unknown_since!.toISOString());

    // The execution service answers again and the workflow is running: the item leaves.
    expect(await reconciler().reconcileRun(tenant, runId)).toBe('running');
    expect(await outcomeItems(alice, runId)).toEqual([]);
    expect((await check(runId)).unknown_since).toBeNull();

    // A new unknown episode starts again, from its own observation.
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const again = await check(runId);
    expect(again.unknown_since!.getTime()).toBeGreaterThan(first.unknown_since!.getTime());
    expect((await outcomeItems(alice, runId))[0]!.outcome!.unknownSince).toBe(
      again.unknown_since!.toISOString(),
    );
    await wf(runId).terminate('test: done');
  });
});

describe('a fenced run whose outcome is unknown', () => {
  it('says the cancellation is committed, and a stale closure is still refused after a newer check', async () => {
    const s = await settledRun('Fenced and stale');
    expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
    expect((await outcomeItems(alice, s.runId))[0]!.outcome!.fenced).toBe(false);
    await runtime().requestCancellation(ctx(), s.runId);
    const [item, ...more] = await outcomeItems(alice, s.runId);
    expect(more).toEqual([]);
    const fenced = await runRow(s.runId);
    expect(item!.outcome).toMatchObject({
      fenced: true,
      cancelRequestedAt: fenced.cancel_requested_at!.toISOString(),
    });
    expect(item!.detail).toBe(
      'Whether this run finished is not known: the execution service could not be reached. Its cancellation is committed, so nothing new can start. Review it and close it, or let the platform keep checking.',
    );
    await onlyOwners(s.runId);

    // The owner reviewed revision r; the platform looks again (r+1) before they confirm.
    const seen = (await review(s.runId)).observation!.revision;
    expect(item!.outcome!.checkRevision).toBe(seen);
    expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
    expect((await abandon(s.runId, seen).expect(412)).body.code).toBe('precondition_failed');
    const after = await outcomeItems(alice, s.runId);
    expect(after).toHaveLength(1);
    expect(after[0]!.outcome!.checkRevision).toBe(seen + 1);
    expect((await runRow(s.runId)).state).toBe('queued');

    // Closing at the current revision removes it.
    await abandon(s.runId, seen + 1).expect(200);
    expect(await outcomeItems(alice, s.runId)).toEqual([]);
    expect((await check(s.runId)).state).toBe('abandoned');
  });

  it('a racing late worker finish and an owner closure: either way the item is gone', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
    const acts = createActivities({
      db: wdb,
      envelopeKey: TEST_ENVELOPE_KEY,
      modelFor: modelRegistry('http://127.0.0.1:9'),
      log: pino({ level: 'silent' }),
    } as Parameters<typeof createActivities>[0]);
    try {
      for (let i = 0; i < 2; i += 1) {
        const s = await settledRun(`Race ${i}`);
        expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
        await runtime().requestCancellation(ctx(), s.runId);
        const [item] = await outcomeItems(alice, s.runId);
        expect(item!.outcome!.fenced).toBe(true);
        const token = signEnvelope(
          { runId: s.runId, tenantId: tenant, exp: Math.floor(Date.now() / 1000) + 600 },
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
        const close = () => abandon(s.runId, item!.outcome!.checkRevision).then((r) => r.status);
        const [a, b] = await Promise.all(i % 2 ? [close(), late()] : [late(), close()]);
        const status = (i % 2 ? a : b) as number;
        expect([200, 409]).toContain(status);
        expect(['failed', 'cancelled']).toContain((await runRow(s.runId)).state);
        expect(await outcomeItems(alice, s.runId)).toEqual([]);
      }
    } finally {
      await wdb.destroy();
    }
  });
});

describe('recovery removes the item', () => {
  it('a workflow found ended once the service answers: recovered, no item', async () => {
    const s = await settledRun('Recovered');
    await api.deps.temporal.workflow.start('agentRun', {
      taskQueue: `nobody-${randomUUID()}`,
      workflowId: `agent-run-${s.runId}`,
      args: ['not-a-token'],
    });
    workflows.push(s.runId);
    await wf(s.runId).terminate('test: ended');
    expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
    expect(await outcomeItems(alice, s.runId)).toHaveLength(1);
    expect(await reconciler().reconcileRun(tenant, s.runId)).toBe('recovered');
    expect(await outcomeItems(alice, s.runId)).toEqual([]);
    expect((await check(s.runId)).unknown_since).toBeNull();
  });
});

describe('the database owns unknown_since', () => {
  it('ignores a value written directly', async () => {
    const s = await settledRun('Direct write');
    expect(await unreachable().reconcileRun(tenant, s.runId)).toBe('unknown');
    const before = await check(s.runId);
    await db.su.query(
      `UPDATE run_outcome_checks SET unknown_since = '2000-01-01', detail = detail WHERE run_id = $1`,
      [s.runId],
    );
    expect((await check(s.runId)).unknown_since).toEqual(before.unknown_since);
  });
});
