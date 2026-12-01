import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Agent, AgentRun, InvitationCreated, Task, TaskDetail } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Model quality credit goes to the run the person reviewed (RUN-009, ADR-0099). Real
 * PostgreSQL, Keycloak tokens and Temporal; no worker listens, so what only a run produces (its
 * end and its MODEL_COMPLETED events, with the route that served each step) is arranged
 * directly. Every review decision goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner, creates the work
let dave: ApiClient; // member, reviews it
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agent: Agent;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const R = {
  a: 'openai-compatible:alpha:m',
  b: 'openai-compatible:beta:m',
  down: 'openai-compatible:down:m',
  local: 'openai-compatible:local:m',
};

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);

async function events(runId: string, routes: (string | null)[]) {
  let seq = 100;
  for (const route of routes)
    await db.su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        tenant,
        p.company,
        runId,
        seq++,
        route ? 'MODEL_COMPLETED' : 'MODEL_FAILED',
        JSON.stringify(route ? { route } : { route: R.down }),
      ],
    );
}

/** Copies a run of the task as another ended attempt, created and ended `later` seconds on. */
async function cloneRun(runId: string, state: 'succeeded' | 'failed', later: number) {
  const cols = (
    await db.su.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'agent_runs' ORDER BY ordinal_position`,
    )
  ).rows.map((c) => c.column_name);
  const override: Record<string, string> = {
    id: 'gen_random_uuid()',
    workflow_id: `'agent-run-copy-' || gen_random_uuid()::text`,
    state: `'${state}'`,
    outcome: state === 'failed' ? `'failed'` : `'completed_unverified'`,
    created_at: `now() + interval '${later} seconds'`,
    ended_at: `now() + interval '${later} seconds'`,
    failure_reason: state === 'failed' ? `'failed'` : 'NULL',
  };
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (${cols.join(', ')})
       SELECT ${cols.map((c) => override[c] ?? c).join(', ')} FROM agent_runs WHERE id = $1
       RETURNING id`,
      [runId],
    )
  ).rows[0]!.id;
}

/** A task in review after one succeeded run whose model steps used `routes`. */
async function reviewed(title: string, routes: (string | null)[]) {
  const t = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Works'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .at(native.publicUrl)
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const run = AgentRun.parse(
    (
      await alice
        .post(
          `/v1/tasks/${t.id}/runs`,
          { agentId: agent.id },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  await db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [run.id],
  );
  await events(run.id, routes);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return { taskId: t.id, runId: run.id };
}
/** A review decision through the API, expecting `status`. */
const decide = async (
  taskId: string,
  to: 'accepted' | 'ready',
  body: Record<string, unknown>,
  status: number,
  who = dave,
  headers?: Record<string, string>,
) =>
  who
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to, reason: to === 'accepted' ? 'good' : 'needs more work', ...body },
      headers ?? ifm((await detail(taskId)).task.version),
    )
    .expect(status);
const samples = async (taskId: string) =>
  (
    await db.su.query<{ run_id: string; route: string; outcome: string }>(
      `SELECT q.run_id, q.route, q.outcome FROM model_quality_stats q
         JOIN agent_runs r ON r.id = q.run_id WHERE r.task_id = $1 ORDER BY q.created_at, q.id`,
      [taskId],
    )
  ).rows;
const audited = async (taskId: string) =>
  (
    await db.su.query<{ metadata: Record<string, unknown> }>(
      `SELECT event_metadata AS metadata FROM audit_events WHERE resource_id = $1 AND action IN ('task.accepted','task.ready')
        ORDER BY created_at DESC LIMIT 1`,
      [taskId],
    )
  ).rows[0]?.metadata;

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `test-quality-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'quality-tenant');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'quality-other') };
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('review verdicts credit the reviewed run (RUN-009, ADR-0099)', () => {
  it('an explicit review of the older of two succeeded runs credits only its final route', async () => {
    const { taskId, runId: older } = await reviewed('Two attempts', [R.b, R.a]);
    const newer = await cloneRun(older, 'succeeded', 5);
    await events(newer, [R.b]);
    await decide(taskId, 'ready', { reviewedRunId: older }, 200);
    expect(await samples(taskId)).toEqual([{ run_id: older, route: R.a, outcome: 'rework' }]);
    expect((await audited(taskId))?.qualitySample).toEqual({ runId: older, route: R.a });
  });

  it('credits the fallback route that completed the step, not the one that failed', async () => {
    const { taskId, runId } = await reviewed('Fallback', [null, R.local]);
    await decide(taskId, 'accepted', { reviewedRunId: runId, noEvidenceCited: true }, 200);
    expect(await samples(taskId)).toEqual([{ run_id: runId, route: R.local, outcome: 'accepted' }]);
  });

  it('an unnamed review of a task with one succeeded run credits that run', async () => {
    const { taskId, runId } = await reviewed('One attempt', [R.a]);
    // A failed attempt does not make the attribution ambiguous.
    const failed = await cloneRun(runId, 'failed', 3);
    await events(failed, [R.b]);
    await decide(taskId, 'accepted', {}, 200);
    expect(await samples(taskId)).toEqual([{ run_id: runId, route: R.a, outcome: 'accepted' }]);
  });

  it('an unnamed review of a task with two succeeded runs records nothing', async () => {
    const { taskId, runId } = await reviewed('Ambiguous', [R.a]);
    await events(await cloneRun(runId, 'succeeded', 5), [R.b]);
    await decide(taskId, 'accepted', {}, 200);
    expect(await samples(taskId)).toEqual([]);
    expect((await audited(taskId))?.qualitySample).toBeNull();
  });

  it('a reviewed run without a completed model step, or a failed one, records nothing', async () => {
    const a = await reviewed('No completed step', [null]);
    await decide(a.taskId, 'ready', { reviewedRunId: a.runId }, 200);
    expect(await samples(a.taskId)).toEqual([]);

    const b = await reviewed('Reviewed the failed attempt', [R.a]);
    const failed = await cloneRun(b.runId, 'failed', 3);
    await events(failed, [R.b]);
    await decide(b.taskId, 'ready', { reviewedRunId: failed }, 200);
    expect(await samples(b.taskId)).toEqual([]);
  });

  it('only the first verdict on a run counts', async () => {
    const { taskId, runId } = await reviewed('Reviewed twice', [R.a]);
    await decide(taskId, 'ready', { reviewedRunId: runId }, 200);
    for (const s of ['running', 'in_review'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
    await decide(taskId, 'accepted', { reviewedRunId: runId }, 200);
    expect(await samples(taskId)).toEqual([{ run_id: runId, route: R.a, outcome: 'rework' }]);
  });

  it('another task’s run, a stale or refused review record no sample', async () => {
    const { taskId, runId } = await reviewed('Guarded', [R.a]);
    const other = await reviewed('Other task', [R.b]);
    const foreign = await decide(taskId, 'accepted', { reviewedRunId: other.runId }, 404);
    expect(foreign.body.errors).toEqual([expect.objectContaining({ path: 'reviewedRunId' })]);
    const v = (await detail(taskId)).task.version;
    await decide(taskId, 'accepted', { reviewedRunId: runId }, 412, dave, ifm(v - 1));
    // An auditor may not review, the creator may not accept her own work, another tenant
    // cannot see the task.
    await decide(taskId, 'accepted', { reviewedRunId: runId }, 403, carol);
    await decide(taskId, 'accepted', { reviewedRunId: runId }, 403, alice);
    await decide(taskId, 'accepted', { reviewedRunId: runId }, 404, bob, {
      ...bh,
      'If-Match': `"${v}"`,
    });
    expect(await samples(taskId)).toEqual([]);
    expect(await samples(other.taskId)).toEqual([]);
    expect((await detail(taskId)).task.state).toBe('in_review');
  });
});
