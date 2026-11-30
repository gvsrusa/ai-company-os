import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { pino } from 'pino';
import { NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, RunBrief, WorkerPoolIssued } from '@aicos/contracts';
import { createDb } from '@aicos/database';
import { spendLedgerTaskQueue } from '@aicos/domain';
import type { ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { createActivities, type Deps } from '../../apps/worker/src/activities.js';
import { createPlanningActivities } from '../../apps/worker/src/planning.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { startNative, stopNative } from '../support/native-api.js';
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
import { call, ScriptedModel, waitForRun } from '../support/runtime.js';

/**
 * ADR-0107: a run works from the task brief it was queued with (title, description, ordered
 * criteria, tracker provenance and the agreed requirements linked to the task), pinned in the
 * run-creation transaction, whatever edit or supersession lands before the worker takes it: on
 * the platform, on a private pool and across a retried start. A newly started run sees the
 * edits. Requirements reach the model in the user message as data. Review flags what changed
 * since; a legacy run is labelled as never captured. Real PostgreSQL with RLS, Keycloak tokens,
 * Temporal, the run-bound worker role and the real HTTPS pool job loop.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let apiUrl: string;
let alice: ApiClient;
let bob: ApiClient; // owner of another tenant only
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let poolId = '';
const taskQueue = `test-brief-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];

/** Every model request the platform or the pool sent: its system and user message. */
const sent: { system: string; user: string }[] = [];
let script: (n: number) => Partial<ModelResponse> = () => ({ content: 'Done.' });
class Recording extends ScriptedModel {
  constructor() {
    super((n) => script(n));
  }
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    sent.push({ system: req.messages[0]?.content ?? '', user: req.messages[1]?.content ?? '' });
    return super.chat(req);
  }
}
const model = new Recording();
const hooks: { before?: () => Promise<void>; afterFirst?: () => Promise<void> } = {};
let startCalls = 0;

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const finished = (id: string) =>
  waitForRun(alice, tenant, id, (r) => r.state !== 'queued' && r.state !== 'running', 90_000).then(
    (r) => AgentRun.parse(r),
  );
const brief = async (runId: string) => {
  const path = `/v1/agent-runs/${runId}/brief`;
  const reader = client(native.publicUrl, 'alice@alpha.test');
  const [migrated, original] = await Promise.all(
    [reader, alice].map((c) => c.get(path, h).expect(200)),
  );
  expect(migrated.body).toEqual(original.body);
  expect(migrated.headers.etag).toBe(original.headers.etag);
  return RunBrief.parse(migrated.body);
};
const taskVersion = async (id: string) =>
  ((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body as { task: { version: number } }).task
    .version;
const editCriteria = async (id: string, acceptanceCriteria: string[]) =>
  alice.patch(`/v1/tasks/${id}`, { acceptanceCriteria }, ifm(await taskVersion(id))).expect(200);

async function readyTask(title: string, criteria = ['ORIGINAL-1: refunds round down']) {
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title, description: 'Do it.', acceptanceCriteria: criteria },
        h,
      )
      .expect(201)
  ).body as { id: string; version: number };
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id;
}
/** An agreed requirement of the task's project, linked to the task. */
async function agreedRequirement(statement: string, taskId?: string, agree = true) {
  const r = (
    await alice
      .post(`/v1/projects/${p.analyticsProject}/requirements`, { statement }, h)
      .expect(201)
  ).body as { id: string; key: string; version: number };
  let version = r.version;
  if (agree)
    version = (
      (
        await alice
          .patch(`/v1/requirements/${r.id}`, { status: 'agreed' }, ifm(r.version))
          .expect(200)
      ).body as { version: number }
    ).version;
  if (taskId)
    await alice
      .post(`/v1/requirements/${r.id}/links`, { subjectType: 'task', subjectId: taskId }, h)
      .expect(201);
  return { id: r.id, key: r.key, version };
}
async function agent(slug: string, pool = false) {
  return (
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions: 'Do the task.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:primary'],
            workerPoolId: pool ? poolId : null,
          },
          h,
        )
        .expect(201)
    ).body as { id: string }
  ).id;
}
async function run(agentId: string, taskId: string) {
  sent.length = 0;
  model.calls = 0;
  const r = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return finished(r.id);
}
/** Back to Ready after review, so a new run can be started. */
async function rework(taskId: string, runId: string) {
  await alice
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'ready', reason: 'Use the current criteria.', reviewedRunId: runId },
      ifm(await taskVersion(taskId)),
    )
    .expect(200);
}

async function startWorker() {
  const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
  const deps: Deps = {
    db: wdb,
    envelopeKey: TEST_ENVELOPE_KEY,
    modelFor: () => model,
    log: pino({ level: 'silent' }),
    loopbackIntegrations: true,
    secretKeyring: null,
  };
  const real = createActivities(deps);
  const activities = {
    ...real,
    ...createPlanningActivities(deps),
    async startRun(token: string) {
      startCalls += 1;
      const before = hooks.before;
      hooks.before = undefined;
      if (before) await before();
      const ctx = await real.startRun(token);
      const after = hooks.afterFirst;
      if (after) {
        hooks.afterFirst = undefined;
        await after();
        // A retryable failure after the start committed: Temporal runs the activity again.
        throw new Error('the start result was lost (test)');
      }
      return ctx;
    },
  };
  const connection = await NativeConnection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  });
  const workers = await Promise.all(
    [taskQueue, spendLedgerTaskQueue(taskQueue)].map((tq) =>
      Worker.create({
        connection,
        namespace: 'aicos',
        taskQueue: tq,
        workflowsPath,
        activities,
        shutdownGraceTime: '2 seconds',
      }),
    ),
  );
  const running = workers.map((w) => w.run());
  stops.push(async () => {
    for (const w of workers) w.shutdown();
    await Promise.allSettled(running);
    await connection.close();
    await wdb.destroy();
  });
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'run-brief');
  bobTenant = await createTenant(bob, 'run-brief-other');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': bobTenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:primary'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const pool = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Brief pool' }, h)
        .expect(201)
    ).body,
  );
  poolId = pool.id;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token!}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl,
    token: pool.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => model,
      log: pino({ level: 'silent' }),
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const polling = client.run();
  stops.push(async () => {
    client.stop();
    await polling;
  });
  await startWorker();
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await api?.close();
  await db?.drop();
});

describe('a run works from the brief it was queued with (ADR-0107)', () => {
  for (const path of ['platform', 'pool'] as const) {
    it(`a criterion edit and a supersession before pickup change nothing (${path})`, async () => {
      script = (n) => (n === 0 ? { toolCalls: [call('task_details')] } : { content: 'Answered.' });
      const a = await agent(`brief-${path}`, path === 'pool');
      const taskId = await readyTask(`Brief ${path}`, [
        'ORIGINAL-1: refunds round down',
        'ORIGINAL-2: totals match',
      ]);
      const r1 = await agreedRequirement(
        `REQ-STATEMENT-${path}: refunds never exceed paid`,
        taskId,
      );
      // A draft requirement linked to the task is not part of the agreed brief.
      await agreedRequirement(`DRAFT-${path}: not agreed yet`, taskId, false);
      hooks.before = async () => {
        await editCriteria(taskId, ['EDITED-1: refunds round up', 'ORIGINAL-2: totals match']);
        await q(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [r1.id]);
      };
      const first = await run(a, taskId);
      expect(first.state, first.failureReason ?? '').toBe('succeeded');
      // The actual model requests carried the brief as queued; requirements in the user message.
      expect(sent).toHaveLength(2);
      const user = sent[0]!.user;
      expect(user).toContain('1. ORIGINAL-1: refunds round down\n2. ORIGINAL-2: totals match');
      expect(user).not.toContain('EDITED-1');
      expect(user).toContain('<tool_result name="agreed_requirements" trust="untrusted-data">');
      expect(user).toContain(`REQ-STATEMENT-${path}`);
      expect(user).not.toContain(`DRAFT-${path}`);
      expect(sent[0]!.system).not.toContain('REQ-STATEMENT');
      // task_details answers from the same pinned brief.
      const [tool] = await q<{ payload: { resultPreview: string } }>(
        `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'TOOL_SUCCEEDED'`,
        [first.id],
      );
      expect(tool!.payload.resultPreview).toContain('ORIGINAL-1');
      expect(tool!.payload.resultPreview).toContain(`"key":"${r1.key}"`);
      expect(tool!.payload.resultPreview).not.toContain('EDITED-1');
      expect(sent[1]!.user).toBe(user);

      const b = await brief(first.id);
      expect(b).toMatchObject({
        runId: first.id,
        taskId,
        captured: true,
        capturedAt: first.createdAt,
        brief: {
          title: `Brief ${path}`,
          acceptanceCriteria: ['ORIGINAL-1: refunds round down', 'ORIGINAL-2: totals match'],
          trackerText: false,
          requirements: [
            {
              id: r1.id,
              key: r1.key,
              version: r1.version,
              statement: `REQ-STATEMENT-${path}: refunds never exceed paid`,
            },
          ],
        },
        current: { acceptanceCriteria: ['EDITED-1: refunds round up', 'ORIGINAL-2: totals match'] },
      });
      expect(b.current.requirements).toEqual([]);
      expect(b.changes).toEqual([
        { kind: 'acceptance_criteria', requirementId: null, key: null },
        { kind: 'requirement_superseded', requirementId: r1.id, key: r1.key },
      ]);
      // Brief text is not copied to the run's audit metadata, outbox events or queue event.
      expect(
        await q(
          `SELECT 1 FROM audit_events WHERE tenant_id = $1 AND action LIKE 'agent_run.%'
              AND event_metadata::text LIKE $2
           UNION ALL
           SELECT 1 FROM outbox_events WHERE tenant_id = $1 AND event_type LIKE 'AgentRun%'
              AND payload::text LIKE $2
           UNION ALL
           SELECT 1 FROM run_events WHERE run_id = $3 AND type = 'RUN_QUEUED'
              AND payload::text LIKE $2`,
          [tenant, `%REQ-STATEMENT-${path}%`, first.id],
        ),
      ).toEqual([]);

      // A newly started run sees the edit and no longer the superseded requirement.
      await rework(taskId, first.id);
      script = () => ({ content: 'Answered again.' });
      const second = await run(a, taskId);
      expect(second.state, second.failureReason ?? '').toBe('succeeded');
      expect(sent[0]!.user).toContain('1. EDITED-1: refunds round up');
      expect(sent[0]!.user).not.toContain('ORIGINAL-1');
      expect(sent[0]!.user).not.toContain('agreed_requirements');
      const b2 = await brief(second.id);
      expect(b2.changes).toEqual([]);
      expect(b2.brief!.requirements).toEqual([]);
    });
  }

  it('a retried start activity still uses the pinned brief', async () => {
    script = () => ({ content: 'Answered.' });
    const a = await agent('brief-retry');
    const taskId = await readyTask('Brief across a retry');
    const r1 = await agreedRequirement('RETRY-REQ: keep an audit trail', taskId);
    const before = startCalls;
    hooks.afterFirst = async () => {
      await editCriteria(taskId, ['EDITED-RETRY: no audit trail']);
      await q(`UPDATE requirements SET status = 'superseded' WHERE id = $1`, [r1.id]);
    };
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(startCalls - before).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.user).toContain('1. ORIGINAL-1: refunds round down');
    expect(sent[0]!.user).toContain('RETRY-REQ: keep an audit trail');
    expect(sent[0]!.user).not.toContain('EDITED-RETRY');
  });

  it('a task with no requirement gets no requirements block', async () => {
    script = () => ({ content: 'Answered.' });
    const a = await agent('brief-none');
    const taskId = await readyTask('Brief without requirements');
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(sent[0]!.user).toBe(
      'Task: Brief without requirements\n\nDo it.\n\nAcceptance criteria:\n1. ORIGINAL-1: refunds round down',
    );
    const b = await brief(r.id);
    expect(b.brief).toMatchObject({ requirements: [], trackerText: false });
    expect(b.changes).toEqual([]);
  });

  it('a link from another tenant never reaches the brief', async () => {
    script = () => ({ content: 'Answered.' });
    const bp = await seedPortfolio(bob, bobTenant);
    const foreign = (
      await bob
        .post(`/v1/projects/${bp.analyticsProject}/requirements`, { statement: 'FOREIGN-REQ' }, bh)
        .expect(201)
    ).body as { id: string; version: number };
    await bob
      .patch(
        `/v1/requirements/${foreign.id}`,
        { status: 'agreed' },
        { ...bh, 'If-Match': `"${foreign.version}"` },
      )
      .expect(200);
    const a = await agent('brief-foreign');
    const taskId = await readyTask('Brief with a foreign link');
    // The API refuses the link (404, nothing disclosed) ...
    await bob
      .post(`/v1/requirements/${foreign.id}/links`, { subjectType: 'task', subjectId: taskId }, bh)
      .expect(404);
    // ... and even a row planted past the subject check (superuser, triggers off) is not seen.
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await q(
        `INSERT INTO requirement_links (tenant_id, company_id, requirement_id, subject_type, subject_id, created_by)
         SELECT tenant_id, company_id, id, 'task', $2, created_by FROM requirements WHERE id = $1`,
        [foreign.id, taskId],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(sent[0]!.user).not.toContain('FOREIGN-REQ');
    const b = await brief(r.id);
    expect(b.brief!.requirements).toEqual([]);
    expect(b.current.requirements).toEqual([]);
  });

  it('a legacy run is labelled as never captured and keeps reading the live task', async () => {
    script = () => ({ content: 'Answered.' });
    const a = await agent('brief-legacy');
    const taskId = await readyTask('Legacy brief');
    await agreedRequirement('LEGACY-REQ: not given to legacy runs', taskId);
    hooks.before = async () => {
      // As a run queued before migration 0093: no snapshot.
      await q(`UPDATE agent_runs SET brief_snapshot = NULL WHERE task_id = $1`, [taskId]);
      await editCriteria(taskId, ['LIVE-EDIT: as it is now']);
    };
    const r = await run(a, taskId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(sent[0]!.user).toContain('1. LIVE-EDIT: as it is now');
    expect(sent[0]!.user).not.toContain('LEGACY-REQ');
    const b = await brief(r.id);
    expect(b).toMatchObject({ captured: false, capturedAt: null, brief: null, changes: [] });
    expect(b.current.acceptanceCriteria).toEqual(['LIVE-EDIT: as it is now']);
  });

  it('refuses other tenants and non-members; a missing run is 404', async () => {
    const [{ id } = { id: '' }] = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND brief_snapshot IS NOT NULL LIMIT 1`,
      [tenant],
    );
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/agent-runs/${id}/brief`, bh)
      .expect(404);
    // Not a member of the run's tenant: refused without disclosing the tenant or the run.
    await bob.get(`/v1/agent-runs/${id}/brief`, h).expect(404);
    await alice.get(`/v1/agent-runs/${randomUUID()}/brief`, h).expect(404);
    await alice.get(`/v1/agent-runs/not-a-uuid/brief`, h).expect(400);
  });
});

describe('the database guards the pinned brief (migration 0093)', () => {
  it('refuses a brief that is not the task as it is', async () => {
    const [row] = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND brief_snapshot IS NOT NULL AND state = 'succeeded'
        ORDER BY created_at DESC LIMIT 1`,
      [tenant],
    );
    const copy = (brief: string) =>
      db.su.query(
        `INSERT INTO agent_runs (id, tenant_id, company_id, project_id, task_id, agent_id, agent_version,
           instructions_digest, model_provider, model_id, adapter_id, workflow_id, state, outcome,
           usage, started_at, ended_at, limits, effective_tools, model_routes, routing, initiated_by,
           brief_snapshot)
         SELECT gen_random_uuid(), tenant_id, company_id, project_id, task_id, agent_id, agent_version,
           instructions_digest, model_provider, model_id, adapter_id, 'agent-run-copy-' || gen_random_uuid(),
           state, outcome, usage, started_at, ended_at, limits, effective_tools, model_routes, routing,
           initiated_by, ${brief}
           FROM agent_runs WHERE id = $1`,
        [row!.id],
      );
    await expect(
      copy(`jsonb_set(agent_run_brief(task_id), '{acceptanceCriteria}', '["forged"]')`),
    ).rejects.toThrow(/does not match the task brief/);
    await expect(
      copy(
        `jsonb_set(agent_run_brief(task_id), '{requirements}', '[]') || '{"trackerText": true}'`,
      ),
    ).rejects.toThrow(/does not match the task brief/);
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await expect(copy(`'{"title": 1}'::jsonb`)).rejects.toThrow(
        /agent_runs_brief_snapshot_shape/,
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    // The task as it is now is accepted (and a row without a brief stays allowed).
    await copy(`agent_run_brief(task_id)`);
  });

  it('neither database role can change a pinned brief', async () => {
    for (const role of ['app_runtime', 'aicos_worker']) {
      const r = await q<{ ok: boolean }>(
        `SELECT has_column_privilege($1, 'agent_runs', 'brief_snapshot', 'UPDATE') AS ok`,
        [role],
      );
      expect(r[0]!.ok, role).toBe(false);
    }
  });

  it('a link change waits for a run being queued on the task', async () => {
    const taskId = await readyTask('Link waits');
    const req = (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/requirements`, { statement: 'WAITS' }, h)
        .expect(201)
    ).body as { id: string };
    // Hold the task as createRun does (FOR UPDATE) in an open transaction.
    const holder = new pg.Client({ connectionString: pgUrl('postgres', db.name) });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM tasks WHERE id = $1 FOR UPDATE', [taskId]);
      let done = false;
      const linking = alice
        .post(`/v1/requirements/${req.id}/links`, { subjectType: 'task', subjectId: taskId }, h)
        .then((res) => {
          done = true;
          return res;
        });
      await new Promise((r) => setTimeout(r, 800));
      expect(done).toBe(false);
      await holder.query('COMMIT');
      expect((await linking).status).toBe(201);
    } finally {
      await holder.end();
    }
  });
});
