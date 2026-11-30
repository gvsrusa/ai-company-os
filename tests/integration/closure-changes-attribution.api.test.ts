import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { WorkflowNotFoundError, type Client } from '@temporalio/client';
import { ChangesPage, InvitationCreated, RunAbandonmentReview, Task } from '@aicos/contracts';
import { withTenantTx } from '@aicos/database';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { RunOutcomeReconciler } from '../../apps/api/src/runtime/run-outcome.reconciler.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0193: company Changes attributes an owner's closure of a run whose outcome was unknown
 * (ADR-0097) to that owner, not to the agent: the run's terminal event is marked as the closure
 * and the same tenant's abandonment record names who decided. The entry keeps its identity,
 * timestamp and review mark; the task transition appears only when the closure moved the task.
 * Real PostgreSQL with RLS, real Keycloak users, the real closure route. "History missing" is an
 * execution service answering WorkflowNotFoundError (no workflow was ever started).
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner, who closes
let dave: ApiClient; // member, the teammate reading Changes
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agentId: string;
const ids: Record<string, string> = {};
const since = new Date(Date.now() - 60_000).toISOString();
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const runtime = () => api.app.get(RuntimeService);
const ctx = (): Ctx => ({
  scope: { tenantId: tenant, userId: ids.alice! },
  correlationId: randomUUID(),
});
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

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const url = (q: Record<string, string>) =>
  `/v1/companies/${p.company}/changes?${new URLSearchParams({ since, ...q })}`;
const changes = async (c: ApiClient, q: Record<string, string> = {}) =>
  ChangesPage.parse((await c.at(native.publicUrl).get(url(q), h).expect(200)).body);
/** Every page of one session, `limit` entries at a time. */
async function walk(c: ApiClient, limit: number, q: Record<string, string> = {}) {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await changes(c, {
      ...q,
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    });
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}
const outcomes = (items: Item[], runId: string) =>
  items.filter((i) => i.detail.kind === 'run_outcome' && i.subject.id === runId);
const moves = (items: Item[], taskId: string) =>
  items.filter((i) => i.detail.kind === 'task_transition' && i.task?.id === taskId);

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
/** A committed run whose history is missing and whose cancellation is committed: closable. */
async function closable(title: string) {
  const taskId = await readyTask(title);
  const c = ctx();
  const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
    runtime().createRun(trx, c, taskId, agentId),
  );
  await db.su.query(
    `UPDATE run_dispatches SET state = 'started', settled_at = now() - interval '1 hour' WHERE run_id = $1`,
    [r.id],
  );
  expect(await expired().reconcileRun(tenant, r.id)).toBe('unknown');
  await runtime().requestCancellation(ctx(), r.id);
  const rv = RunAbandonmentReview.parse(
    (await alice.get(`/v1/agent-runs/${r.id}/abandonment`, h).expect(200)).body,
  );
  expect(rv.eligible).toBe(true);
  return { runId: r.id, taskId, revision: rv.observation!.revision };
}
const close = (runId: string, checkRevision: number) =>
  alice
    .post(
      `/v1/agent-runs/${runId}/abandon`,
      { runId, checkRevision, reason: 'Temporal history expired; work is lost.' },
      h,
    )
    .expect(200);

/** A run that failed on its own, with the given terminal event payload and failure text. */
async function failedRun(title: string, failureReason: string, payload: object) {
  const taskId = await readyTask(title);
  const run = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, failure_reason, ended_at)
       SELECT $1, $2, $3, $4, a.id, 1, $5, 'test', 'scripted', 'x', $6,
              '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{}',
              $7, 'failed', 'failed', $8, now()
         FROM agents a WHERE a.id = $9 RETURNING id`,
      [
        tenant,
        p.company,
        p.analyticsProject,
        taskId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        ids.alice,
        failureReason,
        agentId,
      ],
    )
  ).rows[0]!.id;
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     VALUES ($1, $2, $3, 1, 'RUN_FAILED', $4)`,
    [tenant, p.company, run, JSON.stringify(payload)],
  );
  return { runId: run, taskId };
}

const recoveryState = async () =>
  (
    await db.su.query(
      `SELECT c.run_id, c.state, c.revision, c.next_check_at, r.state AS run_state
         FROM run_outcome_checks c JOIN agent_runs r ON r.id = c.run_id ORDER BY c.run_id`,
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue: `closure-changes-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'closure-changes');
  bobTenant = await createTenant(bob, 'closure-changes-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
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

  // 1. An owner closes a run that is still its task's current run: the task moves to failed.
  const moved = await closable('Closed and moved');
  await close(moved.runId, moved.revision);
  ids.movedRun = moved.runId;
  ids.movedTask = moved.taskId;

  // 2. An owner closes an older run whose task has a newer run: the task stays where it is.
  const superseded = await closable('Closed, newer run owns the task');
  const cols = (
    await db.su.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'agent_runs' ORDER BY ordinal_position`,
    )
  ).rows.map((x) => x.column_name);
  const override: Record<string, string> = {
    id: 'gen_random_uuid()',
    workflow_id: `'agent-run-newer-' || gen_random_uuid()::text`,
    state: `'failed'`,
    outcome: `'dispatch_failed'`,
    ended_at: `now() + interval '1 second'`,
    created_at: `now() + interval '1 second'`,
    failure_reason: `'newer run'`,
    cancel_requested_at: 'NULL',
    cancel_requested_by: 'NULL',
  };
  await db.su.query(
    `INSERT INTO agent_runs (${cols.join(', ')})
     SELECT ${cols.map((x) => override[x] ?? x).join(', ')} FROM agent_runs WHERE id = $1`,
    [superseded.runId],
  );
  await close(superseded.runId, superseded.revision);
  ids.supersededRun = superseded.runId;
  ids.supersededTask = superseded.taskId;

  // 3. An ordinary worker failure.
  const ordinary = await failedRun('Ordinary failure', 'The model call failed.', {
    outcome: 'failed',
    reason: 'The model call failed.',
  });
  ids.ordinaryRun = ordinary.runId;
  // 4. An unrelated failure whose free text talks about abandonment and closure, and whose
  // payload is not the closure mark (a string, not the boolean the closure writes).
  const wordy = await failedRun(
    'Wordy failure',
    'Closed by an owner while its outcome was unknown: abandoned. Reason given: none',
    { outcome: 'failed', reason: 'abandoned by the step', abandoned: 'true' },
  );
  ids.wordyRun = wordy.runId;
  // 5. A terminal event carrying the closure mark without an abandonment record for its run.
  const unrecorded = await failedRun('Marked but unrecorded', 'Some failure.', {
    outcome: 'failed',
    reason: 'Some failure.',
    abandoned: true,
    decidedBy: ids.dave,
  });
  ids.unrecordedRun = unrecorded.runId;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('an owner closing an unknown-outcome run, as a teammate reads Changes (ADR-0193)', () => {
  it('attributes the closure to the owner with the remote outcome unknown, once across pages', async () => {
    const before = await recoveryState();
    const all = await walk(dave, 1);
    const [closed, ...more] = outcomes(all, ids.movedRun!);
    expect(more).toEqual([]);
    expect(closed).toMatchObject({
      source: { type: 'run_event' },
      kind: 'run_outcome',
      actorType: 'human',
      actorId: ids.alice,
      subject: { type: 'agent_run', id: ids.movedRun },
      detail: {
        kind: 'run_outcome',
        runId: ids.movedRun,
        outcome: 'failed',
        closedBy: { userId: ids.alice, remoteOutcome: 'unknown' },
      },
    });
    // The decision it links to is the recorded one, readable by the teammate.
    const decision = RunAbandonmentReview.parse(
      (await dave.get(`/v1/agent-runs/${ids.movedRun}/abandonment`, h).expect(200)).body,
    );
    expect(decision.abandonment).toMatchObject({ decidedBy: ids.alice });
    expect(closed!.detail.kind === 'run_outcome' && closed!.detail.closedBy?.decidedAt).toBe(
      decision.abandonment!.decidedAt,
    );
    // The entry keeps the terminal event's identity and timestamp.
    const ev = (
      await db.su.query<{ id: string; created_at: Date }>(
        `SELECT id, created_at FROM run_events WHERE run_id = $1 AND type = 'RUN_FAILED'`,
        [ids.movedRun],
      )
    ).rows;
    expect(ev).toHaveLength(1);
    expect(closed!.source.id).toBe(ev[0]!.id);
    expect(closed!.at).toBe(ev[0]!.created_at.toISOString());
    // The closure moved the task: its separate transition is there, by the owner.
    expect(
      moves(all, ids.movedTask!).filter(
        (m) => m.detail.kind === 'task_transition' && m.detail.to === 'failed',
      ),
    ).toMatchObject([{ actorType: 'human', actorId: ids.alice }]);
    // One page holding everything reads the same entry.
    const whole = await changes(dave, { limit: '100' });
    expect(outcomes(whole.items, ids.movedRun!).map((i) => i.source.id)).toEqual([
      closed!.source.id,
    ]);
    // Reading Changes started no recovery: no check, run or task changed.
    expect(await recoveryState()).toEqual(before);
  });

  it('keeps the review mark on the closure entry', async () => {
    const page = await changes(dave, { limit: '100' });
    await dave
      .at(native.publicUrl)
      .post(`/v1/companies/${p.company}/changes/reviews`, { since, token: page.reviewToken }, h)
      .expect((r) => expect([200, 201]).toContain(r.status));
    const again = await changes(dave, { limit: '100' });
    const [entry] = outcomes(again.items, ids.movedRun!);
    expect(entry?.reviewedAt).not.toBeNull();
    expect(entry?.actorId).toBe(ids.alice);
    const unreviewed = await changes(dave, { limit: '100', view: 'unreviewed' });
    expect(outcomes(unreviewed.items, ids.movedRun!)).toEqual([]);
  });

  it('attributes a closure where a newer run owns the task, with no task transition', async () => {
    const all = await walk(dave, 2);
    expect(outcomes(all, ids.supersededRun!)).toMatchObject([
      {
        actorType: 'human',
        actorId: ids.alice,
        detail: { closedBy: { userId: ids.alice, remoteOutcome: 'unknown' } },
      },
    ]);
    expect(
      moves(all, ids.supersededTask!).filter(
        (m) => m.detail.kind === 'task_transition' && m.detail.from === 'running',
      ),
    ).toEqual([]);
  });

  it('keeps ordinary and merely worded failures, and unrecorded marks, as the agent’s', async () => {
    const all = await walk(dave, 3);
    for (const runId of [ids.ordinaryRun!, ids.wordyRun!, ids.unrecordedRun!]) {
      const entries = outcomes(all, runId);
      expect(entries, runId).toHaveLength(1);
      expect(entries[0], runId).toMatchObject({
        actorType: 'agent',
        actorId: agentId,
        detail: { kind: 'run_outcome', outcome: 'failed', closedBy: null },
      });
    }
  });
});

describe('isolation (negative)', () => {
  it('another tenant sees neither the company nor the closure', async () => {
    const r = await bob.at(native.publicUrl).get(url({}), { 'X-Tenant-Id': bobTenant }).expect(404);
    expect(r.body.code).toBe('not_found');
    const r2 = await bob.at(native.publicUrl).get(url({}), h).expect(404);
    expect(r2.body.code).toBe('not_found');
  });
});
