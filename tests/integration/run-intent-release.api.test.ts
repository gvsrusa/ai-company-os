import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  InvitationCreated,
  RunIntent,
  RunPreview,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Authorized work starts when its last blocker clears (ADR-0061 §2, extending ADR-0056 run
 * intents): a capability delivery that releases the task, or the removal of a dependency edge.
 * Real PostgreSQL, Keycloak tokens and Temporal; no worker listens on the task queue, so a
 * started run stays queued. A second API instance points at an execution service that does not
 * answer, to show a dispatch failure after the release committed.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeDown: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner: the provider team's decisions and deliveries
let carol: ApiClient; // auditor
let dave: ApiClient; // member: the consumer team, authorizes runs in advance
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const taskQueue = `test-release-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const inAWeek = () => new Date(Date.now() + 6 * 86_400_000).toISOString();

async function task(title: string, who = dave): Promise<Task> {
  return Task.parse(
    (
      await who
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body,
  );
}
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const authorize = async (taskId: string) => {
  const v = (await detail(taskId)).task.version;
  return RunIntent.parse(
    (
      await dave
        .put(`/v1/tasks/${taskId}/run-intent`, { agentId: agent.id, expiresAt: inAWeek() }, ifm(v))
        .expect(200)
    ).body,
  );
};
const preview = async (taskId: string) =>
  RunPreview.parse(
    (await dave.get(`/v1/tasks/${taskId}/run-preview?agentId=${agent.id}`, h).expect(200)).body,
  );
const runsOf = async (taskId: string) =>
  (
    await db.su.query<{ id: string; initiated_by: string; state: string; outcome: string | null }>(
      'SELECT id, initiated_by, state, outcome FROM agent_runs WHERE task_id = $1',
      [taskId],
    )
  ).rows;
const intentAudit = async (taskId: string) =>
  (
    await db.su.query<{ action: string; event_metadata: Record<string, unknown> }>(
      `SELECT action, event_metadata FROM audit_events WHERE resource_id = $1 AND action LIKE 'task.run_intent.%' ORDER BY created_at`,
      [taskId],
    )
  ).rows;

/** A generic dependency: `taskId` waits for a fresh task that stays open. */
async function dependOnOpenWork(taskId: string) {
  const d = await task(`Prerequisite of ${taskId.slice(0, 8)}`);
  await dave
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: d.id, reason: 'needs it' }, h)
    .expect(201);
  return d.id;
}
const removeEdge = (taskId: string, dependsOn: string, who: ApiClient = rustAlice, headers = h) =>
  who.delete(`/v1/tasks/${taskId}/dependencies/${dependsOn}`, headers);

/**
 * A capability request (dave asks, alice's provider team takes it) that blocks `taskId`; it is in
 * provider review, so only the delivery is left. Returns the request id and version.
 */
async function capabilityFor(taskId: string) {
  let cr = (
    await dave
      .post(
        `/v1/companies/${p.company}/capability-requests`,
        {
          requesterProjectId: p.analyticsProject,
          consumerApplicationId: p.analyticsApp,
          providerApplicationId: p.commerceApp,
          title: `Refund totals for ${taskId.slice(0, 8)}`,
          requestedOutcome: 'Orders expose refunds.',
          acceptanceCriteria: ['Refunds are returned'],
          inspectedVersionIds: [p.ordersV1],
          gapEvidence: 'No refund data in 1.0.0.',
          targetEnvironment: 'staging',
          dataClassification: 'internal',
          blockedTaskIds: [taskId],
        },
        h,
      )
      .expect(201)
  ).body as { id: string; version: number };
  for (const action of ['triage', 'accept', 'start', 'submit_review'])
    cr = (
      await alice
        .post(
          `/v1/capability-requests/${cr.id}/actions`,
          { action, reason: action },
          ifm(cr.version),
        )
        .expect(200)
    ).body;
  return cr;
}
const deliver = (cr: { id: string; version: number }, who: ApiClient = rustAlice, headers = h) =>
  who.post(
    `/v1/capability-requests/${cr.id}/delivery`,
    { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ids.evidence], reason: 'Published' },
    { ...headers, 'If-Match': `"${cr.version}"` },
  );

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  nativeDown = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_ADDRESS: '127.0.0.1:9',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db, { taskQueue });
  // Same database, but an execution service that refuses connections.
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'release-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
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
  ids.evidence = (
    await db.su.query<{ id: string }>(`SELECT id FROM evidence_records WHERE subject_id = $1`, [
      p.ordersV1,
    ])
  ).rows[0]!.id;
  ids.bobTenant = await createTenant(bob, 'release-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await stopNative(nativeDown?.child);
  await api?.close();
  await db?.drop();
});

describe('a capability delivery that releases the task', () => {
  it('consumes the intent and starts exactly one run, on the author’s authority', async () => {
    const w = await task('Show refunds');
    const cr = await capabilityFor(w.id);
    expect((await detail(w.id)).task.state).toBe('blocked');
    const intent = await authorize(w.id);
    // Run readiness counts the undelivered request's provider task as open.
    const before = await preview(w.id);
    expect(before.reasons).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'dependency_open' })]),
    );

    const res = await deliver(cr).expect(200);
    expect(res.body.state).toBe('published');
    const runs = await runsOf(w.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!).toMatchObject({ initiated_by: ids.dave, state: 'queued' });
    const d = await detail(w.id);
    expect(d.task.state).toBe('running');
    expect(d.runIntent).toMatchObject({ id: intent.id, status: 'consumed', runId: runs[0]!.id });
    expect(
      (await intentAudit(w.id)).map((a) => [a.action, a.event_metadata.capabilityRequestId]),
    ).toEqual([
      ['task.run_intent.authorized', undefined],
      ['task.run_intent.consumed', cr.id],
    ]);
    // Nothing is consumed twice: the delivery is not repeatable and no second run exists.
    await deliver({ ...cr, version: res.body.version }).expect(409);
    expect(await runsOf(w.id)).toHaveLength(1);
  });

  it('an edited task is released but not started: the authorization was for another version', async () => {
    const w = await task('Show refund reasons');
    const cr = await capabilityFor(w.id);
    await authorize(w.id);
    const v = (await detail(w.id)).task.version;
    await dave
      .patch(`/v1/tasks/${w.id}`, { title: 'Show refund reasons (new scope)' }, ifm(v))
      .expect(200);
    await deliver(cr).expect(200);
    expect(await runsOf(w.id)).toHaveLength(0);
    const d = await detail(w.id);
    // The release itself stands: the task is ready for a person to start.
    expect(d.task.state).toBe('ready');
    expect(d.runIntent).toMatchObject({ status: 'failed', failureCode: 'task_changed' });
  });

  it('a task that still waits on other work stays blocked and keeps its intent', async () => {
    const w = await task('Refund dashboard');
    const cr = await capabilityFor(w.id);
    const other = await dependOnOpenWork(w.id);
    await authorize(w.id);
    await deliver(cr).expect(200);
    expect(await runsOf(w.id)).toHaveLength(0);
    expect((await detail(w.id)).task.state).toBe('blocked');
    expect((await detail(w.id)).runIntent?.status).toBe('active');
    // Readiness names the other work only: the delivered request's provider task does not block.
    const open = (await preview(w.id)).reasons.filter((r) => r.code === 'dependency_open');
    expect(open).toHaveLength(1);
    expect(open[0]!.message).toMatch(/Prerequisite of/);
    // Removing the last blocker starts it: the delivered request's edge no longer counts.
    await removeEdge(w.id, other).expect(204);
    expect(await runsOf(w.id)).toHaveLength(1);
    expect((await detail(w.id)).runIntent?.status).toBe('consumed');
  });
});

describe('removing a dependency edge', () => {
  it('consumes the intent when it was the last blocker', async () => {
    const w = await task('Export ledger');
    const dep = await dependOnOpenWork(w.id);
    const intent = await authorize(w.id);
    await removeEdge(w.id, dep).expect(204);
    const runs = await runsOf(w.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!).toMatchObject({ initiated_by: ids.dave });
    expect((await detail(w.id)).runIntent).toMatchObject({
      id: intent.id,
      status: 'consumed',
      runId: runs[0]!.id,
    });
    expect((await intentAudit(w.id)).at(-1)).toMatchObject({
      action: 'task.run_intent.consumed',
      event_metadata: expect.objectContaining({ removedDependencyOn: dep }),
    });
  });

  it('does nothing while another dependency is still open', async () => {
    const w = await task('Export ledger v2');
    const a = await dependOnOpenWork(w.id);
    await dependOnOpenWork(w.id);
    await authorize(w.id);
    await removeEdge(w.id, a).expect(204);
    expect(await runsOf(w.id)).toHaveLength(0);
    expect((await detail(w.id)).runIntent?.status).toBe('active');
  });

  it('an author who lost the right to start runs starts nothing; the removal stands', async () => {
    const w = await task('Reconcile payouts');
    const dep = await dependOnOpenWork(w.id);
    await authorize(w.id);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      await removeEdge(w.id, dep).expect(204);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
    expect(await runsOf(w.id)).toHaveLength(0);
    const d = await detail(w.id);
    expect(d.dependsOn).toEqual([]);
    expect(d.runIntent).toMatchObject({ status: 'failed', failureCode: 'author_not_allowed' });
  });

  it('a dispatch failure leaves the removal committed and the intent failed with the reason', async () => {
    const w = await task('Rebuild search index');
    const dep = await dependOnOpenWork(w.id);
    const intent = await authorize(w.id);
    await removeEdge(w.id, dep, client(nativeDown.publicUrl, 'alice@alpha.test')).expect(204);
    const d = await detail(w.id);
    expect(d.dependsOn).toEqual([]);
    const runs = await runsOf(w.id);
    expect(runs).toEqual([
      expect.objectContaining({ state: 'failed', outcome: 'dispatch_failed' }),
    ]);
    expect(d.task.state).toBe('ready');
    expect(d.runIntent).toMatchObject({
      id: intent.id,
      status: 'failed',
      failureCode: 'not_ready',
      runId: runs[0]!.id,
    });
    expect(d.runIntent!.failureReason).toMatch(/execution service is unavailable/);
    expect((await intentAudit(w.id)).map((a) => a.action)).toEqual([
      'task.run_intent.authorized',
      'task.run_intent.failed',
    ]);
  }, 60_000);
});

describe('races and isolation', () => {
  it('delivery, edge removal and a manual start racing start at most one run', async () => {
    for (let round = 0; round < 3; round += 1) {
      const w = await task(`Race ${round}`);
      const cr = await capabilityFor(w.id);
      const dep = await dependOnOpenWork(w.id);
      await authorize(w.id);
      const manual = () =>
        dave.post(
          `/v1/tasks/${w.id}/runs`,
          { agentId: agent.id },
          { ...h, 'Idempotency-Key': randomUUID() },
        );
      const [delivered, removed, started] = await Promise.all([
        deliver(cr),
        removeEdge(w.id, dep),
        manual(),
      ]);
      expect(delivered.status).toBe(200);
      expect(removed.status).toBe(204);
      expect([202, 409]).toContain(started.status);
      // A manual start after both blockers cleared finds the task already running.
      const after = await manual();
      expect([202, 409]).toContain(after.status);
      const runs = await runsOf(w.id);
      expect(runs).toHaveLength(1);
      const d = await detail(w.id);
      expect(d.task.state).toBe('running');
      expect(['consumed', 'failed']).toContain(d.runIntent?.status);
      if (d.runIntent?.status === 'consumed') expect(d.runIntent.runId).toBe(runs[0]!.id);
    }
  });

  it('another tenant gets 404 and changes nothing; an auditor gets 403', async () => {
    const w = await task('Guarded');
    const cr = await capabilityFor(w.id);
    const dep = await dependOnOpenWork(w.id);
    await authorize(w.id);
    await removeEdge(w.id, dep, client(native.publicUrl, 'bob@beta.test'), bh).expect(404);
    await deliver(cr, client(native.publicUrl, 'bob@beta.test'), bh).expect(404);
    await removeEdge(w.id, dep, client(native.publicUrl, 'carol@alpha.test')).expect(403);
    expect(await runsOf(w.id)).toHaveLength(0);
    const d = await detail(w.id);
    expect(d.runIntent?.status).toBe('active');
    expect(d.dependsOn).toHaveLength(2);
  });
});
