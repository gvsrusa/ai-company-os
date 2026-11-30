import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Worker } from '@temporalio/worker';
import {
  Agent,
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  WorkerPoolIssued,
} from '@aicos/contracts';
import {
  ModelError,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createDb, withTenantTx } from '@aicos/database';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { RunCancelReconciler } from '../../apps/api/src/runtime/run-cancel.reconciler.js';
import { authorizeEffect } from '../../apps/worker/src/run-fence.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { startNative, stopNative } from '../support/native-api.js';
import { runNativeCancelReconcile } from '../../apps/api/src/operations/native-reconcile.js';
import { fetchHistory } from '../support/history.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0092: task-run cancellation that sticks after the workflow started, and one absolute run
 * deadline enforced before every effect. Real PostgreSQL, Keycloak tokens, Temporal and the
 * run-bound worker role. Models are scripted so the order of a cancellation or the deadline
 * against an in-flight call is exact; every model call they receive is counted. "The API
 * stopped after the commit" is the committed half of the request (RuntimeService
 * .requestCancellation) without the after-commit delivery that would follow it.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
const recoverNative = (namespace = 'aicos') =>
  runNativeCancelReconcile(
    db.runtimeUrl,
    process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    namespace,
  );
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `test-cancel-deadline-${randomUUID()}`;
const started: string[] = [];
let standIn: RepoStandIn | null = null;

type Reply = Partial<ModelResponse>;
/** A scripted route whose every call is counted and may wait for the test. */
class Hooked extends ScriptedModel implements ModelAdapter {
  requests: ModelRequest[] = [];
  constructor(private readonly reply: (n: number, req: ModelRequest) => Promise<Reply> | Reply) {
    super(() => ({}));
  }
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    const n = this.calls++;
    this.requests.push(req);
    const r = await this.reply(n, req);
    return {
      content: r.content ?? '',
      toolCalls: r.toolCalls ?? [],
      promptTokens: r.promptTokens ?? 100,
      completionTokens: r.completionTokens ?? 20,
      durationMs: 1,
    };
  }
}
const models: Record<string, Hooked> = {};
const route = (r: string) => {
  const m = models[r];
  if (!m) throw new Error(`no scripted model for ${r}`);
  return m;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}

const runtime = () => api.app.get(RuntimeService);
const reconciler = () => api.app.get(RunCancelReconciler);
const ctx = (userId = ids.alice!): Ctx => ({
  scope: { tenantId: tenant, userId },
  correlationId: randomUUID(),
});
const wf = (runId: string) => api.deps.temporal.workflow.getHandle(`agent-run-${runId}`);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const getRun = async (id: string) =>
  AgentRun.parse((await alice.get(`/v1/agent-runs/${id}`, h).expect(200)).body);
const finished = (id: string, timeoutMs = 60_000) =>
  waitForRun(
    alice,
    tenant,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    timeoutMs,
  ).then((r) => AgentRun.parse(r));
const until = async (what: string, f: () => Promise<boolean> | boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
};

async function readyTask(title: string, project = p.analyticsProject, repositoryId?: string) {
  const t = (
    await alice
      .post(
        `/v1/projects/${project}/tasks`,
        {
          title,
          description: 'Do it.',
          acceptanceCriteria: ['Done'],
          ...(repositoryId ? { repositoryId } : {}),
        },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id as string;
}
async function agent(slug: string, routes: string[], extra: Record<string, unknown> = {}) {
  return Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Engineer',
            instructions: 'Do the task.',
            allowedTools: ['task_details', 'catalog_search'],
            modelRoutes: routes,
            ...extra,
          },
          h,
        )
        .expect(201)
    ).body,
  ).id;
}
/** Starts a run normally (API, after-commit dispatch). */
async function start(agentId: string, taskId?: string) {
  const t = taskId ?? (await readyTask(`Task ${randomUUID().slice(0, 8)}`));
  const r = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t}/runs`, { agentId }, h).expect(202)).body,
  );
  started.push(r.id);
  return { run: r, taskId: t };
}
/** Starts a run whose time limit is `seconds` (set on the committed run before its dispatch). */
async function startWithLimit(agentId: string, seconds: number, taskId?: string) {
  const t = taskId ?? (await readyTask(`Timed ${randomUUID().slice(0, 8)}`));
  const c = ctx();
  const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
    runtime().createRun(trx, c, t, agentId),
  );
  started.push(r.id);
  await db.su.query(
    `UPDATE agent_runs SET limits = jsonb_set(limits, '{maxDurationSeconds}', to_jsonb($2::int)) WHERE id = $1`,
    [r.id, seconds],
  );
  expect((await runtime().dispatchRun(c, r.id, 'now')).state).toBe('started');
  return { run: r, taskId: t };
}

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const transitionsOf = (taskId: string) =>
  q<{ from_state: string; to_state: string; run_id: string | null }>(
    'SELECT from_state, to_state, run_id FROM task_transitions WHERE task_id = $1 ORDER BY created_at, id',
    [taskId],
  );
const reservations = (runId: string) =>
  q<{ route: string; state: string; prompt_tokens: string | null }>(
    'SELECT route, state, prompt_tokens FROM model_spend_reservations WHERE agent_run_id = $1 ORDER BY created_at',
    [runId],
  );
const effects = (runId: string) =>
  q<{ kind: string; seq: number; authorized_at: Date }>(
    'SELECT kind, seq, authorized_at FROM run_effect_authorizations WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const cancellation = async (runId: string) =>
  (
    await q<{ state: string; attempts: number; last_error: string | null }>(
      'SELECT state, attempts, last_error FROM run_cancellations WHERE run_id = $1',
      [runId],
    )
  )[0];
const taskState = async (taskId: string) =>
  (await q<{ state: string }>('SELECT state FROM tasks WHERE id = $1', [taskId]))[0]!.state;
const overdue = (runId: string) =>
  q(
    `UPDATE run_cancellations SET due_at = now() - interval '1 second', claimed_until = NULL WHERE run_id = $1`,
    [runId],
  );
const count = (rows: { type: string }[], type: string) =>
  rows.filter((e) => e.type === type).length;

/** GitHub stand-in for the coding run: every call goes to the fixture repository. */
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            if (!standIn) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = standIn.service(token) as unknown as Record<
              string,
              (...a: unknown[]) => unknown
            >;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (r) => route(r), { repoFor });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cancel-deadline');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'cancel-deadline-other') };
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'catalog_search', 'workspace_write', 'workspace_read'],
        allowedModelRoutes: ['test:primary', 'test:backup'],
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
  ids.solo = await agent('solo', ['test:primary']);
  ids.pair = await agent('pair', ['test:primary', 'test:backup']);
}, 120_000);

afterAll(async () => {
  for (const id of started)
    await wf(id)
      .terminate('test cleanup')
      .catch(() => undefined);
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  standIn?.remove();
  await db?.drop();
});

describe('cancellation after the workflow started (ADR-0092)', () => {
  it('survives an API stop right after the commit: one cancellation, one task transition', async () => {
    const g = gate();
    models['test:primary'] = new Hooked(async (n) => {
      if (n === 0) {
        await g.opened;
        return { toolCalls: [call('task_details')] };
      }
      return { content: 'done' };
    });
    const { run, taskId } = await start(ids.solo!);
    await until('the first model call', () => route('test:primary').calls === 1);
    expect((await wf(run.id).describe()).status.name).toBe('RUNNING');

    // The API commits the request and stops before delivering it.
    expect(await runtime().requestCancellation(ctx(), run.id)).toEqual({ repeated: false });
    const shown = await getRun(run.id);
    expect(shown).toMatchObject({
      state: 'running',
      cancelRequestedBy: ids.alice,
      cancelDelivery: 'pending',
    });
    expect(shown.cancelRequestedAt).not.toBeNull();
    // Not yet due: the after-commit delivery has its grace period.
    expect((await reconciler().runOnce()).claimed).toBe(0);

    // A missing namespace also reports NOT_FOUND. Keep this request for the correct namespace.
    await overdue(run.id);
    expect(await recoverNative('missing-' + randomUUID())).toMatchObject({
      claimed: 1,
      pending: 1,
    });
    expect(await cancellation(run.id)).toMatchObject({ state: 'pending' });

    // A restarted API delivers the request to the still-running workflow.
    await overdue(run.id);
    expect(await recoverNative()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(await cancellation(run.id)).toMatchObject({ state: 'delivered' });
    g.open();
    const done = await finished(run.id);
    expect(done).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });

    const ev = await eventsOf(run.id);
    expect(count(ev, 'RUN_CANCELLED')).toBe(1);
    expect(count(ev, 'TOOL_REQUESTED')).toBe(0); // the tool after the cancellation never started
    expect(route('test:primary').calls).toBe(1);
    // The call authorized before the cancellation keeps its settled usage.
    expect(await reservations(run.id)).toEqual([
      expect.objectContaining({ route: 'test:primary', state: 'settled', prompt_tokens: '100' }),
    ]);
    expect(await transitionsOf(taskId)).toEqual([
      expect.objectContaining({ from_state: 'proposed', to_state: 'ready' }),
      expect.objectContaining({ from_state: 'ready', to_state: 'running', run_id: run.id }),
      expect.objectContaining({ from_state: 'running', to_state: 'ready', run_id: run.id }),
    ]);
    expect(await taskState(taskId)).toBe('ready');
    expect((await reconciler().runOnce()).claimed).toBe(0);
    const audits = await q<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id = $1 AND action LIKE 'agent_run.cancel_%' ORDER BY created_at`,
      [run.id],
    );
    expect(audits.map((a) => a.action)).toEqual([
      'agent_run.cancel_requested',
      'agent_run.cancel_recovered',
    ]);
  });

  it('keeps the original actor and time on a repeated request; a cancelled run cannot succeed', async () => {
    const g = gate();
    models['test:primary'] = new Hooked(async () => {
      await g.opened;
      return { content: 'done' };
    });
    const { run } = await start(ids.solo!);
    await until('the model call', () => route('test:primary').calls === 1);
    const first = AgentRun.parse(
      (await rustAlice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202)).body,
    );
    expect(first).toMatchObject({ cancelRequestedBy: ids.alice, cancelDelivery: 'delivered' });
    const again = AgentRun.parse(
      (await dave.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202)).body,
    );
    expect(again.cancelRequestedBy).toBe(ids.alice);
    expect(again.cancelRequestedAt).toBe(first.cancelRequestedAt);
    // Defense in depth: the database refuses to rewrite the request or to let the run succeed.
    await expect(
      q(`UPDATE agent_runs SET cancel_requested_at = now() WHERE id = $1`, [run.id]),
    ).rejects.toThrow(/records its cancellation request once/);
    await expect(
      q(
        `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified' WHERE id = $1`,
        [run.id],
      ),
    ).rejects.toThrow(/cannot succeed/);
    g.open();
    expect(await finished(run.id)).toMatchObject({ state: 'cancelled' });
    const audits = await q(
      `SELECT 1 FROM audit_events WHERE resource_id = $1 AND action = 'agent_run.cancel_requested'`,
      [run.id],
    );
    expect(audits).toHaveLength(1);
    await rustAlice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(409);
  });

  it('cancellation committed first refuses the fallback: no outbound call', async () => {
    models['test:primary'] = new Hooked(async (n) => {
      if (n === 0) {
        await runtime().requestCancellation(ctx(), runId);
        throw new ModelError('provider unavailable', true, 'not_sent');
      }
      return { content: 'never' };
    });
    models['test:backup'] = new Hooked(() => ({ content: 'never' }));
    let runId = '';
    const t = await readyTask('Cancel before fallback');
    const c = ctx();
    const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
      runtime().createRun(trx, c, t, ids.pair!),
    );
    runId = r.id;
    started.push(r.id);
    await runtime().dispatchRun(c, r.id, 'now');
    expect(await finished(r.id)).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect(route('test:primary').calls).toBe(1);
    expect(route('test:backup').calls).toBe(0);
    // Only the first route was ever authorized, and released: it was provably not sent.
    expect(await reservations(r.id)).toEqual([
      expect.objectContaining({ route: 'test:primary', state: 'released' }),
    ]);
    expect(count(await eventsOf(r.id), 'RUN_CANCELLED')).toBe(1);
    expect(await taskState(t)).toBe('ready');
  });

  it('a fallback authorized first finishes and is settled; the late worker cannot succeed', async () => {
    let runId = '';
    models['test:primary'] = new Hooked(() => {
      throw new ModelError('provider unavailable', true, 'not_sent');
    });
    models['test:backup'] = new Hooked(async () => {
      // The call is already authorized and sent when the cancellation commits.
      await runtime().requestCancellation(ctx(), runId);
      return { content: 'Finished the work.', promptTokens: 300, completionTokens: 40 };
    });
    const t = await readyTask('Cancel during fallback');
    const c = ctx();
    const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
      runtime().createRun(trx, c, t, ids.pair!),
    );
    runId = r.id;
    started.push(r.id);
    await runtime().dispatchRun(c, r.id, 'now');
    const done = await finished(r.id);
    expect(done).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    expect(done.failureReason).toMatch(/cancelled by a person; the run had reached completed/);
    expect(route('test:backup').calls).toBe(1);
    expect(await reservations(r.id)).toEqual([
      expect.objectContaining({ route: 'test:primary', state: 'released' }),
      expect.objectContaining({ route: 'test:backup', state: 'settled', prompt_tokens: '300' }),
    ]);
    const ev = await eventsOf(r.id);
    expect(count(ev, 'MODEL_COMPLETED')).toBe(1); // its evidence stays
    expect(count(ev, 'RUN_COMPLETED')).toBe(0);
    expect(count(ev, 'RUN_CANCELLED')).toBe(1);
    expect(await taskState(t)).toBe('ready'); // never in review
  });

  it('serializes publication and tool authorization with cancellation, in both orders', async () => {
    const wdb = createDb(pgUrl('aicos_worker', db.name), { max: 4 });
    try {
      const live = async () => {
        const t = await readyTask(`Fence ${randomUUID().slice(0, 6)}`);
        const c = ctx();
        const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
          runtime().createRun(trx, c, t, ids.solo!),
        );
        await q(`UPDATE agent_runs SET state = 'running', started_at = now() WHERE id = $1`, [
          r.id,
        ]);
        return { env: { tenantId: tenant, runId: r.id, exp: 0 }, runId: r.id };
      };
      // Cancellation first: the publication is refused before any repository write.
      const a = await live();
      await runtime().requestCancellation(ctx(), a.runId);
      await expect(
        authorizeEffect(wdb, a.env, { kind: 'publication', seq: 30, name: 'pull_request' }),
      ).rejects.toMatchObject({ type: 'RunCancelRequested' });
      await expect(
        authorizeEffect(wdb, a.env, { kind: 'tool', seq: 12, name: 'task_details' }),
      ).rejects.toMatchObject({ type: 'RunCancelRequested' });
      expect(await effects(a.runId)).toEqual([]);

      // Publication first: it is authorized and may finish (a retry of the same effect too);
      // nothing new is authorized after the cancellation.
      const b = await live();
      expect(
        await authorizeEffect(wdb, b.env, { kind: 'publication', seq: 30, name: 'pull_request' }),
      ).toBe('authorized');
      await runtime().requestCancellation(ctx(), b.runId);
      expect(
        await authorizeEffect(wdb, b.env, { kind: 'publication', seq: 30, name: 'pull_request' }),
      ).toBe('existing');
      await expect(
        authorizeEffect(wdb, b.env, { kind: 'tool', seq: 33, name: 'task_details' }),
      ).rejects.toMatchObject({ type: 'RunCancelRequested' });
      expect((await effects(b.runId)).map((e) => e.kind)).toEqual(['publication']);

      // A real race, repeated: whichever commits first decides, never both or neither.
      for (let i = 0; i < 8; i += 1) {
        const r = await live();
        const [auth, cancel] = await Promise.allSettled([
          authorizeEffect(wdb, r.env, { kind: 'publication', seq: 30, name: 'pull_request' }),
          runtime().requestCancellation(ctx(), r.runId),
        ]);
        expect(cancel.status).toBe('fulfilled');
        const [row] = await effects(r.runId);
        const [{ at }] = (await q<{ at: Date }>(
          'SELECT cancel_requested_at AS at FROM agent_runs WHERE id = $1',
          [r.runId],
        )) as [{ at: Date }];
        if (auth.status === 'fulfilled') {
          expect(row).toBeDefined();
          expect(row!.authorized_at.getTime()).toBeLessThanOrEqual(at.getTime());
        } else {
          expect(auth.reason).toMatchObject({ type: 'RunCancelRequested' });
          expect(row).toBeUndefined();
        }
      }
    } finally {
      await wdb.destroy();
    }
  });

  it('during a Temporal outage the request commits and the fence stops the run', async () => {
    const g = gate();
    models['test:primary'] = new Hooked(async (n) => {
      if (n === 0) {
        await g.opened;
        return { toolCalls: [call('task_details')] };
      }
      return { content: 'never' };
    });
    const { run, taskId } = await start(ids.solo!);
    await until('the model call', () => route('test:primary').calls === 1);
    const client = api.deps.temporal.workflow;
    const real = client.getHandle.bind(client);
    // The execution service is unreachable for the API (the worker keeps its own connection).
    client.getHandle = ((id: string) => ({
      ...real(id),
      cancel: () =>
        Promise.reject(new Error('14 UNAVAILABLE: connect ECONNREFUSED 127.0.0.1:7233')),
    })) as typeof client.getHandle;
    try {
      const r = AgentRun.parse(
        (await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202)).body,
      );
      expect(r).toMatchObject({ state: 'running', cancelDelivery: 'pending' });
      expect(await cancellation(run.id)).toMatchObject({
        state: 'pending',
        attempts: 1,
        last_error: expect.stringMatching(/UNAVAILABLE/),
      });
      await overdue(run.id);
      expect(await reconciler().runOnce()).toMatchObject({ claimed: 1, pending: 1 });
      expect(await cancellation(run.id)).toMatchObject({ state: 'pending', attempts: 2 });
      g.open();
      // Never delivered by Temporal: the committed request decides at the next effect.
      expect(await finished(run.id)).toMatchObject({ state: 'cancelled', outcome: 'cancelled' });
    } finally {
      client.getHandle = real;
    }
    const ev = await eventsOf(run.id);
    expect(count(ev, 'RUN_CANCELLED')).toBe(1);
    expect(count(ev, 'TOOL_REQUESTED')).toBe(0);
    expect(route('test:primary').calls).toBe(1);
    expect(await taskState(taskId)).toBe('ready');
    await overdue(run.id);
    expect(await recoverNative()).toMatchObject({ claimed: 1, settled: 1 });
    expect(await cancellation(run.id)).toMatchObject({ state: 'run_ended' });
  });

  it('returns the task to ready only while this run still owns it', async () => {
    const g = gate();
    models['test:primary'] = new Hooked(async () => {
      await g.opened;
      return { content: 'done' };
    });
    const { run, taskId } = await start(ids.solo!);
    await until('the model call', () => route('test:primary').calls === 1);
    // Someone else took the task over meanwhile (a later move into running, not this run's).
    const [task] = await q<{ company_id: string }>('SELECT company_id FROM tasks WHERE id = $1', [
      taskId,
    ]);
    await q(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1, $2, $3, 'ready', 'running', 'human', $4, 'taken over', $5)`,
      [tenant, task!.company_id, taskId, ids.alice, randomUUID()],
    );
    await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    g.open();
    expect(await finished(run.id)).toMatchObject({ state: 'cancelled' });
    expect(await taskState(taskId)).toBe('running');
    expect(
      (await transitionsOf(taskId)).filter(
        (x) => x.from_state === 'running' && x.run_id === run.id,
      ),
    ).toEqual([]);
  });

  it("refuses another tenant's or a non-member's (404) and an auditor's (403) request and hides the records", async () => {
    const g = gate();
    models['test:primary'] = new Hooked(async () => {
      await g.opened;
      return { content: 'done' };
    });
    const { run } = await start(ids.solo!);
    await until('the model call', () => route('test:primary').calls === 1);
    await client(native.publicUrl, 'bob@beta.test')
      .post(`/v1/agent-runs/${run.id}/cancel`, {}, bh)
      .expect(404);
    await client(native.publicUrl, 'bob@beta.test')
      .post(`/v1/agent-runs/${run.id}/cancel`, {}, h)
      .expect(404);
    await client(native.publicUrl, 'carol@alpha.test')
      .post(`/v1/agent-runs/${run.id}/cancel`, {}, h)
      .expect(403);
    expect((await getRun(run.id)).cancelRequestedAt).toBeNull();
    expect(await cancellation(run.id)).toBeUndefined();
    // Records of this tenant stay invisible from another tenant (RLS).
    await rustAlice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h).expect(202);
    const bobId = await me(bob);
    const seen = await withTenantTx(
      api.deps.db,
      { tenantId: bh['X-Tenant-Id']!, userId: bobId },
      async (trx) => ({
        cancellations: await trx.selectFrom('run_cancellations').select('run_id').execute(),
        effects: await trx.selectFrom('run_effect_authorizations').select('run_id').execute(),
      }),
    );
    expect(seen).toEqual({ cancellations: [], effects: [] });
    g.open();
    expect(await finished(run.id)).toMatchObject({ state: 'cancelled' });
  });
});

describe('the run deadline before every effect (ADR-0092)', () => {
  it('a tool that crosses the deadline finishes; the second tool never starts', async () => {
    models['test:primary'] = new Hooked((n) =>
      n === 0
        ? { toolCalls: [call('task_details'), call('catalog_search', { query: 'orders' })] }
        : { content: 'never' },
    );
    const t = await readyTask('Two tools');
    const c = ctx();
    const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
      runtime().createRun(trx, c, t, ids.solo!),
    );
    started.push(r.id);
    await q(
      `UPDATE agent_runs SET limits = jsonb_set(limits, '{maxDurationSeconds}', '3') WHERE id = $1`,
      [r.id],
    );
    // The first tool (seq 10..12) is held at its result record until after the deadline.
    const hold = new pg.Client({ connectionString: db.superUrl });
    await hold.connect();
    try {
      await hold.query('BEGIN');
      await hold.query(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
         SELECT tenant_id, company_id, id, 12, 'TOOL_SUCCEEDED', '{}'::jsonb FROM agent_runs WHERE id = $1`,
        [r.id],
      );
      await runtime().dispatchRun(c, r.id, 'now');
      // Its authorization is committed on its own, before the tool runs.
      await until('the first tool', async () => (await effects(r.id)).length === 1);
      const [{ deadline }] = (await q<{ deadline: Date }>(
        'SELECT deadline_at AS deadline FROM agent_runs WHERE id = $1',
        [r.id],
      )) as [{ deadline: Date }];
      await sleep(Math.max(0, deadline.getTime() - Date.now()) + 500);
      await hold.query('ROLLBACK');
    } finally {
      await hold.end();
    }
    const done = await finished(r.id);
    expect(done).toMatchObject({ state: 'failed', outcome: 'budget_exhausted' });
    expect(done.failureReason).toBe('duration limit of 3s reached');
    const ev = await eventsOf(r.id);
    expect(ev.filter((e) => e.type === 'TOOL_REQUESTED').map((e) => e.seq)).toEqual([10]);
    expect(ev.find((e) => e.seq === 12)?.type).toBe('TOOL_SUCCEEDED'); // the first one finished
    expect((await effects(r.id)).map((e) => [e.kind, e.seq])).toEqual([['tool', 10]]);
    expect(route('test:primary').calls).toBe(1);
  });

  it('an answer just after the deadline keeps its usage and starts nothing more', async () => {
    models['test:primary'] = new Hooked(async (n) => {
      if (n === 0) {
        await sleep(3500);
        return { toolCalls: [call('task_details')], promptTokens: 250, completionTokens: 30 };
      }
      return { content: 'never' };
    });
    const { run } = await startWithLimit(ids.solo!, 3);
    const done = await finished(run.id);
    expect(done).toMatchObject({ outcome: 'budget_exhausted' });
    expect(done.failureReason).toBe('duration limit of 3s reached');
    expect(done.usage).toMatchObject({ steps: 1, promptTokens: 250, completionTokens: 30 });
    expect(done.deadlineAt).not.toBeNull();
    // The call's timeout was bounded by the time left.
    expect(route('test:primary').requests[0]!.timeoutMs).toBeLessThanOrEqual(3000);
    expect(await reservations(run.id)).toEqual([
      expect.objectContaining({ state: 'settled', prompt_tokens: '250' }),
    ]);
    expect(count(await eventsOf(run.id), 'TOOL_REQUESTED')).toBe(0);
    expect(await effects(run.id)).toEqual([]);
  });

  it('a retry whose backoff crosses the deadline, and a fallback at the deadline, send nothing', async () => {
    models['test:primary'] = new Hooked(async () => {
      await sleep(1500);
      throw new ModelError('provider unavailable', true, 'not_sent');
    });
    const a = await startWithLimit(ids.solo!, 3);
    const doneA = await finished(a.run.id);
    expect(doneA).toMatchObject({ outcome: 'budget_exhausted' });
    expect(doneA.failureReason).toBe('duration limit of 3s reached');
    // Attempt 1 failed at ~1.5 s; Temporal's 2 s backoff ends after the deadline.
    expect(route('test:primary').calls).toBe(1);

    models['test:primary'] = new Hooked(async () => {
      await sleep(3300);
      throw new ModelError('provider unavailable', true, 'not_sent');
    });
    models['test:backup'] = new Hooked(() => ({ content: 'never' }));
    const b = await startWithLimit(ids.pair!, 3);
    const doneB = await finished(b.run.id);
    expect(doneB).toMatchObject({ outcome: 'budget_exhausted' });
    expect(route('test:backup').calls).toBe(0);
    expect((await reservations(b.run.id)).map((x) => x.route)).toEqual(['test:primary']);
  });

  it('work that completes just before the boundary is kept', async () => {
    models['test:primary'] = new Hooked(async () => {
      await sleep(2000);
      return { content: 'Done in time.' };
    });
    const { run, taskId } = await startWithLimit(ids.solo!, 4);
    const done = await finished(run.id);
    expect(done).toMatchObject({ state: 'succeeded', outcome: 'completed_unverified' });
    expect(await taskState(taskId)).toBe('in_review');
  });

  it('replays the recorded histories deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','cancelled','succeeded') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThan(3);
    const histories = await Promise.all(
      runs.map(async ({ id }) => ({
        workflowId: `agent-run-${id}`,
        history: await fetchHistory(`agent-run-${id}`),
      })),
    );
    let replayed = 0;
    for await (const r of Worker.runReplayHistories({ workflowsPath }, histories)) {
      expect(r.error, r.workflowId).toBeUndefined();
      replayed += 1;
    }
    expect(replayed).toBe(runs.length);
  });
});

describe('deadline and private pools (ADR-0092)', () => {
  let pool: { id: string; token: string };
  let poolAgent = '';
  const lease = () =>
    api.anon
      .post('/v1/worker-pools/jobs/lease', { version: 'test-pool/1', waitSeconds: 1 })
      .set('Authorization', `Bearer ${pool.token}`);

  beforeAll(async () => {
    const issued = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
        .body,
    );
    pool = { id: issued.id, token: issued.token! };
    poolAgent = await agent('pooled', ['test:primary'], { workerPoolId: pool.id });
  });
  const heartbeat = () =>
    api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
      .set('Authorization', `Bearer ${pool.token}`)
      .expect(200);

  it('a lease never runs past the deadline, and a late pickup does no work', async () => {
    await heartbeat();
    const { run } = await startWithLimit(poolAgent, 5);
    await until(
      'the pool job',
      async () => (await q('SELECT 1 FROM pool_jobs WHERE run_id = $1', [run.id])).length > 0,
    );
    const got = await lease().expect(200);
    const deadline = (await getRun(run.id)).deadlineAt!;
    expect(new Date(got.body.leaseExpiresAt as string).getTime()).toBeLessThanOrEqual(
      new Date(deadline).getTime(),
    );
    const renewed = await api.anon
      .post(`/v1/worker-pools/jobs/${got.body.jobId as string}/renew`, {
        leaseId: got.body.leaseId,
      })
      .set('Authorization', `Bearer ${pool.token}`)
      .expect(200);
    expect(new Date(renewed.body.leaseExpiresAt as string).getTime()).toBeLessThanOrEqual(
      new Date(deadline).getTime(),
    );
    // The pool never answers; past the deadline the job is not offered again.
    const done = await finished(run.id);
    expect(done).toMatchObject({ outcome: 'budget_exhausted' });
    expect(done.failureReason).toBe('duration limit of 5s reached');
    const [job] = await q<{ status: string; error_type: string | null; attempts: number }>(
      'SELECT status, error_type, attempts FROM pool_jobs WHERE run_id = $1',
      [run.id],
    );
    expect(job).toMatchObject({ status: 'expired', error_type: 'RunDeadlinePassed', attempts: 1 });
    await lease().expect(204);

    // A job no pool picked up before the deadline is never leased afterwards.
    const late = await startWithLimit(poolAgent, 3);
    const lateDone = await finished(late.run.id);
    expect(lateDone).toMatchObject({ outcome: 'budget_exhausted' });
    await lease().expect(204);
    const [lateJob] = await q<{ status: string; error_type: string | null; attempts: number }>(
      'SELECT status, error_type, attempts FROM pool_jobs WHERE run_id = $1',
      [late.run.id],
    );
    expect(lateJob).toMatchObject({
      status: 'expired',
      error_type: 'RunDeadlinePassed',
      attempts: 0,
    });
  });
});

describe('coding runs (ADR-0092)', () => {
  it('a final answer just after the deadline writes no pull request', async () => {
    const ref = `env:${tenantSecretPrefix(tenant)}CANCEL_GH_TOKEN`;
    process.env[ref.slice(4)] = 'test-only-repo-token';
    const connection = (
      await alice
        .post(
          `/v1/companies/${p.company}/connections`,
          { displayName: 'GitHub', credentialRef: ref },
          h,
        )
        .expect(201)
    ).body.id as string;
    await q(
      `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
      [connection],
    );
    const repo = (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/repositories`,
          { url: 'https://github.com/acme/late' },
          h,
        )
        .expect(201)
    ).body.id as string;
    await q(
      `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
      [repo, connection],
    );
    standIn = repoStandIn('acme', 'late', { 'README.md': '# late\n' });
    const coder = await agent('late-coder', ['test:primary'], {
      allowedTools: ['workspace_write', 'workspace_read'],
    });
    models['test:primary'] = new Hooked(async (n) => {
      if (n === 0) return { toolCalls: [call('workspace_write', { path: 'a.txt', content: 'x' })] };
      await sleep(4000);
      return { content: 'Done: wrote a.txt.' };
    });
    const t = await readyTask('Late coding', p.commerceProject, repo);
    const { run } = await startWithLimit(coder, 3, t);
    const done = await finished(run.id);
    expect(done).toMatchObject({ outcome: 'budget_exhausted' });
    expect(done.failureReason).toBe('duration limit of 3s reached');
    expect(standIn.pulls).toEqual([]);
    expect(standIn.commits).toEqual([]);
    expect((await effects(run.id)).map((e) => e.kind)).toEqual(['tool']);
    expect(count(await eventsOf(run.id), 'PR_OPENED')).toBe(0);
  });
});
