import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelResponse } from '@aicos/agent-runtime';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import {
  DEFAULT_HISTORY_READ_LIMIT_BYTES,
  HistoryEventTooLarge,
  HistoryNotFound,
  HistoryReadFailed,
  historyConnection,
  readExecutionHistory,
  replayExecution,
  type ExecutionHistory,
  type HistoryService,
} from '../../apps/worker/src/history.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * ADR-0142: one supported way to retrieve and replay a large execution. A real private (pool)
 * run with real PostgreSQL, Keycloak tokens, Temporal, the platform worker and the HTTPS pool job
 * loop records a history over 4 MiB (one bounded model job per step). Then, after the platform
 * worker is restarted:
 *
 * - the SDK's own fetch over a default connection cannot read it (one message over 4 MiB);
 * - the reader, at the default 4 MiB receive limit, pins the run, pages with smaller retries,
 *   verifies order and continuity, and returns exactly the events a 128 MiB read returns; both
 *   replay against today's workflow code, and an altered history does not;
 * - a failed intermediate page is retried with the same token (size and transient errors), a
 *   persistent failure is explicit with no partial history, a single event over a smaller
 *   ceiling names the execution, event and limit, and a missing execution or run is not found;
 * - the maintainer command reads and replays it the same way;
 * - none of this changes the run, its events, pool jobs or spend, or makes a model call.
 */
let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let reader: Connection;
let wide: Connection;
let sdk: Connection;
const taskQueue = `history-replay-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const NS = 'aicos';
const ROUTE = 'test:scripted';
/** Steps that each carry ~60 KB of tool-call arguments (the private argument limit is 64 KB). */
const STEPS = 14;

let calls = 0;
const pad = (k: number) => `${k}:${'é'.repeat(15_000)}${'"\\'.repeat(7_000)}END${k}`;
const scripted = () =>
  new ScriptedModel((_s, _messages: ChatMessage[]): Partial<ModelResponse> => {
    const i = calls;
    calls += 1;
    return i < STEPS
      ? { toolCalls: [call('task_details', { note: pad(i) })] }
      : { content: 'Done.' };
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

/** Everything a read or replay must leave untouched. */
async function snapshot(runId: string) {
  const [row] = await q<Record<string, unknown>>(
    `SELECT r.state, r.usage, r.ended_at, r.failure_reason,
            (SELECT count(*)::int FROM run_events e WHERE e.run_id = r.id) AS events,
            (SELECT count(*)::int FROM pool_jobs j WHERE j.run_id = r.id) AS jobs,
            (SELECT string_agg(j.status || ':' || coalesce(j.finished_at::text, '-'), ',' ORDER BY j.id) FROM pool_jobs j WHERE j.run_id = r.id) AS jobs_state,
            (SELECT count(*)::int FROM model_spend_reservations s WHERE s.run_id = r.id) AS reservations,
            (SELECT string_agg(s.state || ':' || s.reserved_micros || ':' || coalesce(s.settled_micros::text, '-'), ',' ORDER BY s.id) FROM model_spend_reservations s WHERE s.run_id = r.id) AS spend
       FROM agent_runs r WHERE r.id = $1`,
    [runId],
  );
  const d = await new Client({ connection: wide, namespace: NS }).workflow
    .getHandle(`agent-run-${runId}`)
    .describe();
  return { row, calls, historyLength: d.historyLength, status: d.status.name };
}
/** Bytes of every payload in a history (activity inputs and results): a lower bound of its size. */
function payloadBytes(v: unknown, seen = new Set<unknown>()): number {
  if (v instanceof Uint8Array) return v.length;
  if (!v || typeof v !== 'object' || seen.has(v)) return 0;
  seen.add(v);
  let n = 0;
  for (const x of Object.values(v)) n += payloadBytes(x, seen);
  return n;
}
/** Canonical JSON (object keys sorted): protobuf maps carry no defined key order. */
const canon = (v: unknown) =>
  JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
const grpcError = (code: number, details: string) =>
  Object.assign(new Error(`${code} ${details}`), { code, details, metadata: {} });

let runId = '';
let workflowId = '';
let full: ExecutionHistory;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, scripted);
  const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
  reader = await historyConnection({ address });
  wide = await historyConnection({ address, limitBytes: 128 * 1024 * 1024 });
  // The SDK's own defaults (its receive-limit default does not reach grpc-js: 4 MiB applies).
  sdk = await Connection.connect({ address });
  stops.push(
    () => reader.close(),
    () => wide.close(),
    () => sdk.close(),
  );
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'history-replay');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: [ROUTE],
        maxSteps: STEPS + 4,
        maxToolCalls: STEPS + 4,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 900,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Box' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: issued.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => scripted(),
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
  const agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'history-analyst',
          name: 'History analyst',
          roleTitle: 'Analyst',
          instructions: 'Answer the task.',
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
          workerPoolId: issued.id,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title: 'Long private run', description: 'Look it up.', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId }, h).expect(202)).body,
  );
  const r = AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (x) => x.state !== 'queued' && x.state !== 'running',
      300_000,
    ),
  );
  expect(r.state, r.failureReason ?? '').toBe('succeeded');
  expect(calls).toBe(STEPS + 1);
  runId = r.id;
  workflowId = `agent-run-${r.id}`;
  // The platform worker restarts before anything is read.
  await worker.stop();
  worker = await startTestWorker(db, taskQueue, scripted);
  // The reference: one read of the whole execution with a 128 MiB ceiling.
  full = await readExecutionHistory(wide.workflowService, {
    namespace: NS,
    workflowId,
    limitBytes: 128 * 1024 * 1024,
  });
}, 400_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('retrieving a large private execution (ADR-0142)', () => {
  it('the history is over 4 MiB: the SDK fetch over a default connection cannot read it', async () => {
    const before = await snapshot(runId);
    expect(payloadBytes(full.history)).toBeGreaterThan(DEFAULT_HISTORY_READ_LIMIT_BYTES);
    await expect(
      new Client({ connection: sdk, namespace: NS }).workflow.getHandle(workflowId).fetchHistory(),
    ).rejects.toThrow(/larger than max/i);
    expect(await snapshot(runId)).toEqual(before);
  }, 120_000);

  it('at the default limit: pinned, paged with smaller retries, complete and identical; replays the same after the restart', async () => {
    const before = await snapshot(runId);
    const got = await readExecutionHistory(reader.workflowService, { namespace: NS, workflowId });
    expect(got.runId).toBe(full.runId);
    expect(got.closed).toBe(true);
    expect(got.pages).toBeGreaterThan(1);
    expect(got.smallerRetries).toBeGreaterThan(0);
    expect(got.history.events.length).toBe(before.historyLength);
    expect(got.history.events.map((e) => Number(e.eventId))).toEqual(
      Array.from({ length: before.historyLength }, (_, i) => i + 1),
    );
    // Exactly the events a single wide read returns.
    expect(canon(got.history)).toBe(canon(full.history));
    // Pinned: naming the run explicitly reads the same execution.
    const pinned = await readExecutionHistory(reader.workflowService, {
      namespace: NS,
      workflowId,
      runId: got.runId,
    });
    expect(canon(pinned.history)).toBe(canon(got.history));
    // Today's workflow code makes the recorded decisions (after the worker restart, in an
    // isolated replay worker); the wide read replays the same.
    await replayExecution(got);
    await replayExecution(full);
    // An altered history (a different activity at one decision) does not replay.
    const i = got.history.events.findIndex((e) => e.activityTaskScheduledEventAttributes);
    const ev = got.history.events[i]!;
    const altered = [...got.history.events];
    altered[i] = {
      ...ev,
      activityTaskScheduledEventAttributes: {
        ...ev.activityTaskScheduledEventAttributes,
        activityType: { name: 'notTheRecordedActivity' },
      },
    } as typeof ev;
    await expect(replayExecution({ workflowId, history: { events: altered } })).rejects.toThrow();
    // Read-only: no model call, no run, event, pool job or spend change, no new history event.
    expect(await snapshot(runId)).toEqual(before);
  }, 180_000);

  it('a failed intermediate page: retried with the same token, smaller or again', async () => {
    const before = await snapshot(runId);
    const real = reader.workflowService;
    const tokens: (string | null)[] = [];
    let page = 0;
    let tooLarge = 1;
    let unavailable = 1;
    const flaky: HistoryService = {
      describeWorkflowExecution: (r) => real.describeWorkflowExecution(r),
      getWorkflowExecutionHistory: async (r) => {
        const tok = r.nextPageToken ? Buffer.from(r.nextPageToken).toString('base64') : null;
        tokens.push(tok);
        // The second page fails once for its size, then once transiently; then it is served.
        if (tok && page === 1 && tooLarge-- > 0)
          throw grpcError(8, 'Received message larger than max (9999999 vs. 4194304)');
        if (tok && page === 1 && unavailable-- > 0) throw grpcError(14, 'connection reset');
        const res = await real.getWorkflowExecutionHistory(r);
        page += 1;
        return res;
      },
    };
    const got = await readExecutionHistory(flaky, { namespace: NS, workflowId, pageEvents: 8 });
    expect(canon(got.history)).toBe(canon(full.history));
    // The failed page was asked for again with the same continuation token.
    const second = tokens.findIndex((t) => t !== null);
    expect(tokens.slice(second, second + 3)).toEqual([
      tokens[second],
      tokens[second],
      tokens[second],
    ]);

    // A page that keeps failing: explicit, naming the execution, and no partial history.
    let served = 0;
    const broken: HistoryService = {
      describeWorkflowExecution: (r) => real.describeWorkflowExecution(r),
      getWorkflowExecutionHistory: async (r) => {
        if (served >= 2) throw grpcError(14, 'connection reset');
        served += 1;
        return real.getWorkflowExecutionHistory(r);
      },
    };
    const err = await readExecutionHistory(broken, { namespace: NS, workflowId, pageEvents: 8 })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HistoryReadFailed);
    expect((err as Error).message).toContain(workflowId);
    expect((err as Error).message).toContain(full.runId);
    expect((err as Error).message).toMatch(/failed 3 times: connection reset; no partial history/);
    expect(await snapshot(runId)).toEqual(before);
  }, 120_000);

  it('a single event over the read limit is reported with the execution, event and limit', async () => {
    const before = await snapshot(runId);
    const limitBytes = 512 * 1024;
    const small = await historyConnection({
      address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
      limitBytes,
    });
    try {
      const err = await readExecutionHistory(small.workflowService, {
        namespace: NS,
        workflowId,
        limitBytes,
      })
        .then(() => null)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HistoryEventTooLarge);
      const e = err as HistoryEventTooLarge;
      expect(e.execution).toEqual({ namespace: NS, workflowId, runId: full.runId });
      expect(e.limitBytes).toBe(limitBytes);
      // An event of the batch beginning there really is larger than the limit (the batch is a
      // workflow task's completion and the activity it scheduled, carrying one model job).
      const events = full.history.events;
      expect(e.eventId).toBeGreaterThan(1);
      expect(
        Math.max(...events.slice(e.eventId - 1, e.eventId + 4).map((x) => payloadBytes(x))),
      ).toBeGreaterThan(limitBytes);
      // Every event before it is at most the limit.
      expect(
        Math.max(...events.slice(0, e.eventId - 1).map((x) => payloadBytes(x))),
      ).toBeLessThanOrEqual(limitBytes);
      expect(e.message).toBe(
        `history_event_too_large: workflow ${workflowId} run ${full.runId} in namespace ${NS} cannot be read past event ${e.eventId - 1}: the smallest page from event ${e.eventId} on (one stored batch of events) is larger than the read limit of ${limitBytes} bytes, so an event in it alone exceeds the limit; raise the limit to read it`,
      );
    } finally {
      await small.close();
    }
    expect(await snapshot(runId)).toEqual(before);
  }, 120_000);

  it('a missing execution, or a run of it that does not exist, is not found', async () => {
    for (const opts of [
      { workflowId: `agent-run-${randomUUID()}` },
      { workflowId, runId: randomUUID() },
    ]) {
      const err = await readExecutionHistory(reader.workflowService, { namespace: NS, ...opts })
        .then(() => null)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HistoryNotFound);
      expect((err as Error).message).toContain(opts.workflowId);
    }
  });

  it('the maintainer command reads and replays it at the default limit', async () => {
    const before = await snapshot(runId);
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const env = { ...process.env, TEMPORAL_NAMESPACE: NS };
    const ok = spawnSync('npx', ['tsx', 'apps/worker/src/replay-main.ts', workflowId], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain(`read ${before.historyLength} events`);
    expect(ok.stdout).toContain(`run ${full.runId}`);
    expect(ok.stdout).toMatch(/replayed: the current workflow code makes the recorded decisions/);
    const missing = spawnSync(
      'npx',
      ['tsx', 'apps/worker/src/replay-main.ts', `agent-run-${randomUUID()}`],
      { cwd: root, env, encoding: 'utf8', timeout: 120_000 },
    );
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(/^HistoryNotFound: history_not_found: workflow agent-run-/);
    expect(await snapshot(runId)).toEqual(before);
  }, 300_000);
});
