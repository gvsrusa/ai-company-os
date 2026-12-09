/**
 * R4 / 5a (benchmark part): competing bursts, cold/warm pickup, parked mandate waits, simultaneous
 * wake, duplicate settle and restart drills, idle cost. Everything is local and real: a fresh
 * PostgreSQL database, the Rust API (Keycloak tokens), Temporal, the Rust hosted workflow worker
 * (AICOS_TEST_NATIVE_WORKFLOWS) and the in-process TypeScript scripted-model activity host of the
 * test harness. The model is the test-only ScriptedModel with a fixed delay, so the numbers measure
 * the platform's queueing and dispatch, not inference.
 *
 * Usage (infrastructure up, binaries built with `cargo build --bin aicos-api --bin aicos-workflow-worker`):
 *   AICOS_API_BIN=$PWD/target/debug/aicos-api \
 *   AICOS_WORKFLOW_WORKER_BIN=$PWD/target/debug/aicos-workflow-worker \
 *   pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/burst-bench.ts
 * Settings: BENCH_BURSTS (10,100,1000), BENCH_PARKED (10,100,1000 mandated objectives), BENCH_DRILL (40),
 * BENCH_MODEL_DELAY_MS (250), BENCH_B_INTERVAL_MS (1000), BENCH_B_QUIET (20),
 * BENCH_CONCURRENCY (16 API requests in flight), BENCH_TIMEOUT_S (1200 per wait),
 * BENCH_MIN_FREE_GIB (10; the 1000 burst is skipped below it),
 * BENCH_ADMISSION_CAPACITY (32) and BENCH_ADMISSION_HEADROOM (4) for fair admission (ADR-0221;
 * the API runs the admission scheduler, `ADMISSION_SCHEDULER=true`).
 */
/* eslint-disable @typescript-eslint/no-non-null-assertion --
   Like the tests: rows read back are ones this script just created; a missing one should fail loudly. */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { promisify } from 'node:util';
import { Client, Connection } from '@temporalio/client';
import type { ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { ExecutionPolicy, RunMandate } from '@aicos/contracts';
import { createTestDatabase } from '../tests/support/db.js';
import { createTenant, type ApiClient } from '../tests/support/api.js';
import { nativeTestEnv, startRustApi } from '../tests/support/native-api.js';
import { seedPortfolio, type Portfolio } from '../tests/support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../tests/support/runtime.js';
import { startNativeWorkflows } from '../tests/support/native-workflows.js';
import { pgUrl, TEST_ENVELOPE_KEY } from '../tests/support/env.js';

process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
const API_BIN = process.env.AICOS_API_BIN;
const WORKER_BIN = process.env.AICOS_WORKFLOW_WORKER_BIN;
if (!API_BIN || !WORKER_BIN) throw new Error('set AICOS_API_BIN and AICOS_WORKFLOW_WORKER_BIN');

const int = (name: string, fallback: number) => {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(v) || v < 0) throw new Error(`invalid ${name}`);
  return v;
};
const list = (name: string, fallback: string) =>
  (process.env[name] ?? fallback)
    .split(',')
    .filter(Boolean)
    .map((x) => Number(x));
const BURSTS = list('BENCH_BURSTS', '10,100,1000');
const PARKED = list('BENCH_PARKED', '10,100,1000');
const DRILL = int('BENCH_DRILL', 40);
const DELAY = int('BENCH_MODEL_DELAY_MS', 250);
const B_INTERVAL = int('BENCH_B_INTERVAL_MS', 1000);
const B_QUIET = int('BENCH_B_QUIET', 20);
const CONC = int('BENCH_CONCURRENCY', 16);
const TIMEOUT = int('BENCH_TIMEOUT_S', 1200) * 1000;
const API_POOL = String(int('BENCH_API_POOL', 8));
const MIN_FREE_GIB = int('BENCH_MIN_FREE_GIB', 10);
const ADMISSION = {
  ADMISSION_CAPACITY: String(int('BENCH_ADMISSION_CAPACITY', 32)),
  ADMISSION_HEADROOM: String(int('BENCH_ADMISSION_HEADROOM', 4)),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines: string[] = [];
const out = (s = '') => {
  lines.push(s);
  console.log(s);
};
const log = (s: string) => console.error(`[bench ${new Date().toISOString()}] ${s}`);
// A SIGKILLed Rust worker rejects its supervisor's exit promise; the drill expects that.
process.on('unhandledRejection', (e) =>
  log(`unhandled rejection (expected in drill): ${String(e)}`),
);

function q(values: number[]) {
  if (values.length === 0) return { n: 0, p50: '-', p95: '-', max: '-' };
  const s = [...values].sort((a, b) => a - b);
  const rank = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)] ?? 0;
  const f = (ms: number) => (ms / 1000).toFixed(3);
  return { n: s.length, p50: f(rank(0.5)), p95: f(rank(0.95)), max: f(rank(1)) };
}
const qs = (x: ReturnType<typeof q>) => `${x.n}: ${x.p50} / ${x.p95} / ${x.max}`;

async function bounded<T, R>(items: T[], n: number, fn: (t: T, i: number) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await fn(items[i]!, i);
      }
    }),
  );
  return results;
}

/** Retries transient transport failures (the drill restarts the API under load). */
async function retry<T>(fn: () => Promise<T>, tries = 40): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      await sleep(500);
    }
  }
}

/** Scripted model with a fixed delay that counts calls in flight (model activity slots used). */
class BenchModel extends ScriptedModel {
  inflight = 0;
  peak = 0;
  constructor() {
    super(() => ({
      content: JSON.stringify({
        findings: [{ severity: 'high', path: 'src/total.js', line: 1, message: 'Tax is missing.' }],
      }),
      promptTokens: 10,
      completionTokens: 10,
      delayMs: DELAY,
    }));
  }
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    this.inflight++;
    this.peak = Math.max(this.peak, this.inflight);
    try {
      return await super.chat(req);
    } finally {
      this.inflight--;
    }
  }
}
const model = new BenchModel();
const modelFor = () => model;

const db = await createTestDatabase();
const su = db.su;
const sql = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await su.query(text, values)).rows as T[];
const queue = `burst-${randomUUID()}`;
const idleQueue = `burst-idle-${randomUUID()}`;
const temporal = await Connection.connect({
  address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
});
const tclient = new Client({ connection: temporal, namespace: 'aicos' });
const api = await startRustApi(db, {
  taskQueue: queue,
  env: { DATABASE_POOL_MAX: API_POOL, ADMISSION_SCHEDULER: 'true', ...ADMISSION },
});
let idle: Awaited<ReturnType<typeof startRustApi>> | undefined;
let worker: TestWorker | undefined;
let extraWorkflowStop: (() => Promise<void>) | undefined;
const exec = promisify(execFile);

const pids = async (pattern: string, exact = false) => {
  try {
    const { stdout } = await exec('pgrep', exact ? ['-fx', pattern] : ['-f', pattern]);
    return stdout.split('\n').filter(Boolean).map(Number);
  } catch {
    return [];
  }
};
const apiPid = async () => (await pids(API_BIN, true))[0];
const workerPid = async () => (await pids(`${WORKER_BIN} --hosted`))[0];

const parseCpu = (s: string) => {
  // macOS ps cputime: [[hh:]mm:]ss.cc
  const parts = s.trim().split(':').map(Number);
  return parts.reduce((acc, x) => acc * 60 + x, 0);
};
async function psSample(pid: number) {
  const { stdout } = await exec('ps', ['-o', 'cputime=,rss=', '-p', String(pid)]);
  const [cpu, rss] = stdout.trim().split(/\s+/);
  return { cpu: parseCpu(cpu ?? '0'), rssKb: Number(rss) };
}
async function idleCost(label: string, seconds = 30) {
  const procs = [
    ['Rust API', await apiPid()],
    ['Rust workflow worker', await workerPid()],
    ['node harness + TS model-activity host', process.pid],
  ] as const;
  const before = await Promise.all(procs.map(([, p]) => (p ? psSample(p) : null)));
  const ma0 = model.calls;
  await sleep(seconds * 1000);
  const after = await Promise.all(procs.map(([, p]) => (p ? psSample(p) : null)));
  return procs.map(([name, pid], i) => {
    const a = after[i];
    const b = before[i];
    return {
      label,
      name,
      pid,
      cpuPct: a && b ? ((100 * (a.cpu - b.cpu)) / seconds).toFixed(2) : '-',
      rssMb: a ? (a.rssKb / 1024).toFixed(0) : '-',
      modelCalls: model.calls - ma0,
    };
  });
}

/** CPU-seconds each process used between two snapshots, plus container CPU samples. */
async function cpuWatch() {
  const procs = [
    ['api', await apiPid()],
    ['worker', await workerPid()],
    ['node', process.pid],
  ] as const;
  const before = await Promise.all(
    procs.map(([, p]) => (p ? psSample(p).catch(() => null) : null)),
  );
  const t0 = Date.now();
  const docker: Record<string, number[]> = {};
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const { stdout } = await exec('docker', [
          'stats',
          '--no-stream',
          '--format',
          '{{.Name}} {{.CPUPerc}}',
          'aicos-temporal-1',
          'aicos-postgres-1',
        ]);
        for (const l of stdout.trim().split('\n')) {
          const [n, c] = l.split(' ');
          (docker[n!] ??= []).push(Number.parseFloat(c ?? '0'));
        }
      } catch {
        /* ignore */
      }
      await sleep(3000);
    }
  })();
  return async () => {
    stop = true;
    await loop;
    const wall = (Date.now() - t0) / 1000;
    const after = await Promise.all(
      procs.map(([, p]) => (p ? psSample(p).catch(() => null) : null)),
    );
    const parts = procs.map(([name], i) => {
      const a = after[i];
      const b = before[i];
      return a && b
        ? `${name} ${(a.cpu - b.cpu).toFixed(0)} cpu-s (${((100 * (a.cpu - b.cpu)) / wall).toFixed(0)}%)`
        : `${name} -`;
    });
    for (const [n, xs] of Object.entries(docker)) {
      const mean = xs.reduce((x, y) => x + y, 0) / xs.length;
      parts.push(
        `${n.replace('aicos-', '').replace('-1', '')} mean ${mean.toFixed(0)}% / max ${Math.max(...xs).toFixed(0)}% (${xs.length} samples)`,
      );
    }
    return parts.join('; ');
  };
}

interface RunTimes {
  id: string;
  state: string;
  failure_reason: string | null;
  created: Date;
  started: Date | null;
  model: Date | null;
  ended: Date | null;
  queued: Date | null;
  admitted: Date | null;
  /** run_dispatches.settled_at: the API recorded Temporal's start acknowledgement. */
  acked: Date | null;
  workflow_id: string | null;
}
async function runTimes(ids: string[]) {
  return sql<RunTimes>(
    `SELECT r.id::text, r.state, r.failure_reason, r.created_at AS created, r.ended_at AS ended,
            (SELECT min(created_at) FROM run_events e WHERE e.run_id = r.id AND e.type = 'RUN_STARTED') AS started,
            (SELECT min(created_at) FROM run_events e WHERE e.run_id = r.id AND e.type = 'MODEL_REQUESTED') AS model,
            a.queued_at AS queued, a.admitted_at AS admitted,
            d.settled_at AS acked, d.workflow_id
       FROM agent_runs r LEFT JOIN admission_requests a ON a.run_id = r.id
       LEFT JOIN run_dispatches d ON d.run_id = r.id AND d.state = 'started'
      WHERE r.id = ANY($1::uuid[])`,
    [ids],
  );
}
const pickups = (rs: RunTimes[]) =>
  rs.filter((r) => r.started).map((r) => r.started!.getTime() - r.created.getTime());
/** Accepted admission queue entry → RUN_STARTED (ADR-0221). */
const queueToStart = (rs: RunTimes[]) =>
  rs.filter((r) => r.started && r.queued).map((r) => r.started!.getTime() - r.queued!.getTime());
/** Arrivals that were not admitted at once (queued or held before their slot). */
const held = (rs: RunTimes[]) =>
  rs.filter((r) => r.queued && r.admitted?.getTime() !== r.queued.getTime()).length;
/** Held arrivals only: accepted queue entry → admitted (the admission wait itself). */
const admitWait = (rs: RunTimes[]) =>
  rs
    .filter((r) => r.queued && r.admitted && r.admitted.getTime() !== r.queued.getTime())
    .map((r) => r.admitted!.getTime() - r.queued!.getTime());
const firstModel = (rs: RunTimes[]) =>
  rs.filter((r) => r.model).map((r) => r.model!.getTime() - r.created.getTime());
/**
 * ADR-0221 addendum: where the time between admission and RUN_STARTED goes, per run, from the
 * database (admission, start acknowledgement, RUN_STARTED) and the workflow's Temporal history
 * (execution started, first workflow task picked up, startRun scheduled / picked up / completed).
 * Postgres and Temporal run in the same Docker VM, so their clocks agree.
 */
interface Stages {
  queued: number | null;
  admitted: number | null;
  temporalStarted: number | null;
  acked: number | null;
  firstTask: number | null;
  scheduled: number | null;
  pickup: number | null;
  runStarted: number | null;
  completed: number | null;
  startQueue: string | null;
}
type Ts = { seconds?: unknown; nanos?: number | null } | null | undefined;
const tsMs = (t: Ts) => (t ? Number(t.seconds ?? 0) * 1000 + (t.nanos ?? 0) / 1e6 : null);
async function stages(rs: RunTimes[], limit = 300): Promise<Stages[]> {
  const step = Math.max(1, Math.ceil(rs.length / limit));
  const sample = rs.filter((r, i) => r.workflow_id && r.started && i % step === 0);
  return bounded(sample, 8, async (r) => {
    const st: Stages = {
      queued: r.queued?.getTime() ?? null,
      admitted: r.admitted?.getTime() ?? null,
      temporalStarted: null,
      acked: r.acked?.getTime() ?? null,
      firstTask: null,
      scheduled: null,
      pickup: null,
      runStarted: r.started?.getTime() ?? null,
      completed: null,
      startQueue: null,
    };
    try {
      const events = (await tclient.workflow.getHandle(r.workflow_id!).fetchHistory()).events ?? [];
      let id: unknown = null;
      for (const e of events) {
        const t = tsMs(e.eventTime as Ts);
        if (e.workflowExecutionStartedEventAttributes) st.temporalStarted ??= t;
        else if (e.workflowTaskStartedEventAttributes) st.firstTask ??= t;
        else if (
          e.activityTaskScheduledEventAttributes?.activityType?.name === 'startRun' &&
          id === null
        ) {
          id = String(e.eventId);
          st.scheduled = t;
          st.startQueue = e.activityTaskScheduledEventAttributes.taskQueue?.name ?? null;
        } else if (String(e.activityTaskStartedEventAttributes?.scheduledEventId) === id)
          st.pickup ??= t;
        else if (String(e.activityTaskCompletedEventAttributes?.scheduledEventId) === id)
          st.completed ??= t;
      }
    } catch (e) {
      log(`history of ${r.workflow_id}: ${String(e).slice(0, 120)}`);
    }
    return st;
  });
}
const STAGES: [string, keyof Stages, keyof Stages][] = [
  ['queued→admitted', 'queued', 'admitted'],
  ['admitted→Temporal execution started', 'admitted', 'temporalStarted'],
  ['Temporal started→start ack recorded', 'temporalStarted', 'acked'],
  ['Temporal started→first workflow task', 'temporalStarted', 'firstTask'],
  ['first workflow task→startRun scheduled', 'firstTask', 'scheduled'],
  ['startRun scheduled→picked up', 'scheduled', 'pickup'],
  ['startRun picked up→RUN_STARTED', 'pickup', 'runStarted'],
  ['RUN_STARTED→startRun completed (committed)', 'runStarted', 'completed'],
  ['admitted→RUN_STARTED', 'admitted', 'runStarted'],
];
function stageLines(label: string, st: Stages[]) {
  const queues: Record<string, number> = {};
  for (const x of st) {
    const k = (x.startQueue ?? 'unknown').replace(queue, '<queue>');
    queues[k] = (queues[k] ?? 0) + 1;
  }
  out(
    `- ${label} (${st.length} histories; startRun queues: ${Object.entries(queues)
      .map(([k, v]) => `${k} ${v}`)
      .join(', ')})`,
  );
  for (const [name, a, b] of STAGES) {
    const d = st
      .filter((x) => x[a] !== null && x[b] !== null)
      .map((x) => (x[b] as number) - (x[a] as number));
    out(`  - ${name} s ${qs(q(d))}`);
  }
}
const stateCounts = (rs: { state: string }[]) => {
  const c: Record<string, number> = {};
  for (const r of rs) c[r.state] = (c[r.state] ?? 0) + 1;
  return Object.entries(c)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
};
const failures = (rs: RunTimes[]) => {
  const c: Record<string, number> = {};
  for (const r of rs)
    if (r.state === 'failed')
      c[(r.failure_reason ?? '?').slice(0, 80)] =
        (c[(r.failure_reason ?? '?').slice(0, 80)] ?? 0) + 1;
  return Object.entries(c)
    .map(([k, v]) => `${v}x ${k}`)
    .join('; ');
};
async function waitTerminal(ids: string[], timeout = TIMEOUT) {
  const until = Date.now() + timeout;
  for (;;) {
    const [row] = await sql<{ open: string }>(
      `SELECT count(*) FILTER (WHERE state IN ('queued','running')) AS open FROM agent_runs WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    if (Number(row!.open) === 0) return true;
    if (Date.now() > until) {
      log(`timed out with ${row!.open} of ${ids.length} runs open`);
      return false;
    }
    await sleep(500);
  }
}

/** Samples model calls in flight, run states and the model queue backlog. */
function sampler(tenant?: string, exclude: string[] = []) {
  const s: {
    inflight: number;
    running: number;
    queued: number;
    backlog: number | null;
    startBacklog: number | null;
  }[] = [];
  let stop = false;
  let backlogOk = true;
  const loop = (async () => {
    while (!stop) {
      const [row] = await sql<{ running: string; queued: string }>(
        `SELECT count(*) FILTER (WHERE state='running') AS running, count(*) FILTER (WHERE state='queued') AS queued
           FROM agent_runs WHERE ($1::uuid IS NULL OR tenant_id = $1::uuid) AND created_at > now() - interval '1 hour'
            AND id <> ALL($2::uuid[])`,
        [tenant ?? null, exclude],
      );
      let backlog: number | null = null;
      let startBacklog: number | null = null;
      if (backlogOk) {
        try {
          const depth = async (name: string) =>
            Number(
              (
                await temporal.workflowService.describeTaskQueue({
                  namespace: 'aicos',
                  taskQueue: { name, kind: 1 },
                  taskQueueType: 2,
                  reportStats: true,
                })
              ).stats?.approximateBacklogCount ?? 0,
            );
          backlog = await depth(`${queue}-ledger-v1-model-activities-v1`);
          startBacklog = await depth(`${queue}-ledger-v1-start-activities-v1`);
        } catch {
          backlogOk = false;
        }
      }
      s.push({
        inflight: model.inflight,
        running: Number(row!.running),
        queued: Number(row!.queued),
        backlog,
        startBacklog,
      });
      await sleep(250);
    }
  })();
  return {
    async stop() {
      stop = true;
      await loop;
      const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
      const inflight = s.map((x) => x.inflight);
      const bl = s.map((x) => x.backlog).filter((x): x is number => x !== null);
      const sbl = s.map((x) => x.startBacklog).filter((x): x is number => x !== null);
      return {
        samples: s.length,
        inflightMax: Math.max(0, ...inflight),
        inflightMean: mean(inflight).toFixed(2),
        runningMax: Math.max(0, ...s.map((x) => x.running)),
        queuedMax: Math.max(0, ...s.map((x) => x.queued)),
        backlogMax: bl.length ? String(Math.max(...bl)) : 'n/a',
        startBacklogMax: sbl.length ? String(Math.max(...sbl)) : 'n/a',
      };
    },
  };
}

async function openWorkflows(taskQueue: string) {
  try {
    const r = await tclient.workflow.count(
      `TaskQueue = "${taskQueue}" AND ExecutionStatus = "Running"`,
    );
    return String(r.count);
  } catch (e) {
    return `n/a (${String(e).slice(0, 60)})`;
  }
}

// --- Settle job (aicos-api settle-mandate-handoffs) -------------------------------------
const settleEnv = () =>
  nativeTestEnv(db.runtimeUrl, {
    NODE_ENV: 'test',
    TEMPORAL_TASK_QUEUE: queue,
    DATABASE_POOL_MAX: '2',
    ...ADMISSION,
  });
async function settleOnce(): Promise<{ claimed: number; failed: string[] }> {
  const { stdout } = await exec(API_BIN!, ['settle-mandate-handoffs'], { env: settleEnv() });
  return JSON.parse(stdout.trim());
}
/** Starts a settle pass and SIGKILLs it after `ms` (a job lost mid-pass). */
async function settleKilled(ms: number) {
  const child = spawn(API_BIN!, ['settle-mandate-handoffs'], {
    env: settleEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => (output += String(d)));
  const closed = new Promise((r) => child.once('close', r));
  await sleep(ms);
  const killed = child.exitCode === null;
  child.kill('SIGKILL');
  await closed;
  return { killed, output: output.trim() };
}
/** Back-to-back passes (like the drain loop) in `parallel` concurrent loops until `done()`. */
async function settleLoop(done: () => Promise<boolean>, parallel = 1, timeout = TIMEOUT) {
  const t0 = Date.now();
  let passes = 0;
  let claimed = 0;
  const failed: string[] = [];
  const until = Date.now() + timeout;
  let finished = false;
  await Promise.all(
    Array.from({ length: parallel }, async () => {
      while (!finished) {
        try {
          const r = await settleOnce();
          passes++;
          claimed += r.claimed;
          failed.push(...r.failed);
        } catch (e) {
          failed.push(`job error: ${String(e).slice(0, 200)}`);
          await sleep(500);
        }
        if (await done()) finished = true;
        else if (Date.now() > until) {
          log('settle loop timed out');
          finished = true;
        } else await sleep(100);
      }
    }),
  );
  return { passes, claimed, failed, elapsedMs: Date.now() - t0 };
}

// --- Tenants ---------------------------------------------------------------------------
interface Side {
  user: ApiClient;
  tenant: string;
  p: Portfolio;
  h: Record<string, string>;
  agent: string;
  reviewer?: string;
  repo?: string;
}
async function side(who: 'alice@alpha.test' | 'bob@beta.test', slug: string): Promise<Side> {
  const user = await api.as(who);
  const tenant = await createTenant(user, slug);
  const p = await seedPortfolio(user, tenant);
  const h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await user.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await user
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 1800,
        maxCostMicros: 2_000_000,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const agent = async (s: string) =>
    (
      await user
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: s,
            name: s,
            roleTitle: 'Engineer',
            instructions: 'Answer briefly.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  return { user, tenant, p, h, agent: await agent('bench'), reviewer: await agent('reviewer') };
}

async function readyTask(s: Side, title: string, repositoryId?: string) {
  const t = await retry(async () => {
    const r = await s.user.post(
      `/v1/projects/${s.p.analyticsProject}/tasks`,
      {
        title,
        description: 'Answer briefly.',
        acceptanceCriteria: ['One sentence'],
        ...(repositoryId ? { repositoryId } : {}),
      },
      s.h,
    );
    if (r.status !== 201) throw new Error(`task ${r.status} ${JSON.stringify(r.body)}`);
    return r.body as { id: string; version: number };
  });
  await sql(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
  return t.id;
}
async function startRun(s: Side, task: string, key = randomUUID()) {
  const r = await s.user.post(
    `/v1/tasks/${task}/runs`,
    { agentId: s.agent },
    { ...s.h, 'Idempotency-Key': key },
  );
  if (r.status !== 202) throw new Error(`run start ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}

/** Tenant B's steady stream: one new task + run every B_INTERVAL ms. */
function streamB(b: Side, label: string) {
  const ids: string[] = [];
  const errors: string[] = [];
  let stop = false;
  let i = 0;
  const loop = (async () => {
    while (!stop) {
      const t0 = Date.now();
      try {
        const t = await readyTask(b, `B ${label} ${i++}`);
        ids.push(await startRun(b, t));
      } catch (e) {
        errors.push(String(e).slice(0, 160));
      }
      await sleep(Math.max(0, B_INTERVAL - (Date.now() - t0)));
    }
  })();
  return {
    ids,
    errors,
    async stop() {
      stop = true;
      await loop;
    },
  };
}

/** One run submitted alone; client-observed and database intervals until its first model call. */
async function single(s: Side, label: string) {
  const t = await readyTask(s, `single ${label}`);
  const sent = Date.now();
  const id = await startRun(s, t);
  const accepted = Date.now();
  let startedSeen: number | null = null;
  let modelSeen: number | null = null;
  const until = Date.now() + 120_000;
  while (!modelSeen && Date.now() < until) {
    const [r] = await runTimes([id]);
    if (r?.started && !startedSeen) startedSeen = Date.now();
    if (r?.model) modelSeen = Date.now();
    if (!modelSeen) await sleep(20);
  }
  await waitTerminal([id], 120_000);
  const [r] = await runTimes([id]);
  return {
    label,
    id,
    acceptMs: accepted - sent,
    clientStartedMs: startedSeen ? startedSeen - sent : null,
    clientModelMs: modelSeen ? modelSeen - sent : null,
    dbStartedMs: r?.started ? r.started.getTime() - r.created.getTime() : null,
    dbModelMs: r?.model ? r.model.getTime() - r.created.getTime() : null,
    state: r?.state ?? '?',
  };
}

const hostedWorkflows = () =>
  startNativeWorkflows(queue, undefined, undefined, {
    scriptedPlanning: true,
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    envelopeKey: TEST_ENVELOPE_KEY,
  });

let exitCode = 0;
try {
  const df = (await exec('df', ['-h', '/'])).stdout.trim().split('\n').pop();
  log(`disk: ${df}; database ${db.name}`);
  const A = await side('alice@alpha.test', 'burst-a');
  const B = await side('bob@beta.test', 'burst-b');
  A.repo = (
    await A.user
      .post(
        `/v1/applications/${A.p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/insights' },
        A.h,
      )
      .expect(201)
  ).body.id as string;

  // ---- 1. Cold start vs warm -----------------------------------------------------------
  log('cold start');
  const w0 = Date.now();
  worker = await startTestWorker(db, queue, modelFor);
  const workerReadyMs = Date.now() - w0;
  const cold = await single(B, 'cold');
  const warm = [];
  for (let i = 0; i < 10; i++) warm.push(await single(B, `warm ${i}`));
  const idleNone = await idleCost('idle, nothing parked');

  // ---- 2. Quiet baseline for B, then A's bursts with B streaming ------------------------
  log('B quiet baseline');
  const quiet = streamB(B, 'quiet');
  while (quiet.ids.length + quiet.errors.length < B_QUIET) await sleep(100);
  await quiet.stop();
  await waitTerminal(quiet.ids);
  const quietRuns = await runTimes(quiet.ids);

  const bursts = [];
  const skippedBursts: { n: number; reason: string }[] = [];
  for (const n of BURSTS) {
    if (n >= 1000) {
      const df1 = (await exec('df', ['-k', '/'])).stdout.trim().split('\n').pop()!.split(/\s+/);
      const freeGb = Number(df1[3]) / 2 ** 20;
      log(`free disk before ${n}: ${freeGb.toFixed(1)} GiB`);
      if (freeGb < MIN_FREE_GIB) {
        skippedBursts.push({
          n,
          reason: `free disk ${freeGb.toFixed(1)} GiB < ${MIN_FREE_GIB} GiB`,
        });
        continue;
      }
    }
    log(`burst ${n}: creating tasks`);
    const tasks = await bounded(
      Array.from({ length: n }, (_, i) => i),
      CONC,
      (i) => readyTask(A, `A burst ${n} ${i}`),
    );
    const cpu = await cpuWatch();
    const peak0 = model.peak;
    model.peak = 0;
    const samp = sampler();
    const bs = streamB(B, `burst ${n}`);
    await sleep(B_INTERVAL * 2);
    log(`burst ${n}: submitting`);
    const submitStart = Date.now();
    const submitErrors: string[] = [];
    const ids = (
      await bounded(tasks, CONC, async (t) => {
        try {
          return await startRun(A, t);
        } catch (e) {
          submitErrors.push(String(e).slice(0, 160));
          return null;
        }
      })
    ).filter((x): x is string => x !== null);
    const submitMs = Date.now() - submitStart;
    log(`burst ${n}: submitted ${ids.length} in ${submitMs} ms; waiting`);
    const completed = await waitTerminal(ids);
    const drainedMs = Date.now() - submitStart;
    await bs.stop();
    const occ = await samp.stop();
    const cpuUse = await cpu();
    await waitTerminal(bs.ids, 300_000);
    const aRuns = await runTimes(ids);
    const bRuns = await runTimes(bs.ids);
    const bStages = await stages(bRuns);
    const aStages = await stages(aRuns, 200);
    const created = aRuns.map((r) => r.created.getTime());
    const ended = aRuns.filter((r) => r.ended).map((r) => r.ended!.getTime());
    const span = ended.length ? (Math.max(...ended) - Math.min(...created)) / 1000 : NaN;
    bursts.push({
      n,
      submitted: ids.length,
      submitErrors,
      submitMs,
      drainedMs,
      completed,
      aStates: stateCounts(aRuns),
      aFail: failures(aRuns),
      throughput: (ended.length / span).toFixed(1),
      span: span.toFixed(1),
      aPickup: q(pickups(aRuns)),
      bPickup: q(pickups(bRuns)),
      bQueue: q(queueToStart(bRuns)),
      bHeld: held(bRuns),
      bAdmitWait: q(admitWait(bRuns)),
      aHeld: held(aRuns),
      bModel: q(firstModel(bRuns)),
      bStates: stateCounts(bRuns),
      bErrors: bs.errors,
      bStages,
      aStages,
      occ,
      peak: model.peak,
      cpuUse,
    });
    model.peak = Math.max(model.peak, peak0);
    log(`burst ${n}: done ${JSON.stringify(bursts.at(-1)).slice(0, 400)}`);
  }

  // ---- 3. Parked waits, simultaneous wake (with a duplicate settle loop) ---------------
  async function mandated(count: number, label: string) {
    // A second API on a queue no worker serves starts the implementing parents (they never run;
    // their outcome is arranged below), as the mandate integration test does.
    // Its own admission pool is unbounded so no parent waits for (and is started by) the main
    // API's scheduler; the parents' slots settle when their outcome is arranged below.
    idle ??= await startRustApi(db, {
      taskQueue: idleQueue,
      env: { DATABASE_POOL_MAX: '2', ADMISSION_CAPACITY: '100000', ADMISSION_HEADROOM: '0' },
    });
    const idleAlice = await idle.as('alice@alpha.test');
    const items = await bounded(
      Array.from({ length: count }, (_, i) => i),
      CONC,
      async (i) => {
        const t = await readyTask(A, `M ${label} ${i}`, A.repo);
        const m = RunMandate.parse(
          (
            await retry(async () => {
              const r = await A.user.post(
                `/v1/tasks/${t}/mandates`,
                {
                  agentId: A.agent,
                  reviewerAgentId: A.reviewer,
                  permittedOperations: ['implement', 'request_review', 'address_findings'],
                  budgetMicros: 900_000,
                  reviewShareMicros: 300_000,
                  expiresAt: new Date(Date.now() + 6 * 3_600_000).toISOString(),
                },
                { ...A.h, 'Idempotency-Key': `mandate-${label}-${i}` },
              );
              if (r.status !== 201) throw new Error(`mandate ${r.status}`);
              return r;
            })
          ).body,
        );
        const r = await idleAlice.post(
          `/v1/tasks/${t}/runs`,
          { agentId: A.agent, mandateId: m.id },
          { ...A.h, 'Idempotency-Key': randomUUID() },
        );
        if (r.status !== 202) throw new Error(`parent run ${r.status} ${JSON.stringify(r.body)}`);
        return { task: t, mandate: m.id, parent: r.body.id as string, i };
      },
    );
    return items;
  }
  async function publish(items: { task: string; parent: string; i: number }[]) {
    // The implementing run finishes with one written file and a pull request (what the worker
    // and GitHub would produce), exactly as tests/integration/run-mandate.api.test.ts arranges it.
    for (const x of items) {
      const content = 'export const total = (a, b) => a + b;\n';
      const [art] = await sql<{ id: string }>(
        `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
         VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,convert_to($5,'UTF8'),$6) RETURNING id`,
        [
          A.tenant,
          A.p.company,
          `sha256:${'a'.repeat(64)}`,
          Buffer.byteLength(content),
          content,
          x.parent,
        ],
      );
      await sql(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,5,'TOOL_SUCCEEDED',$4)`,
        [
          A.tenant,
          A.p.company,
          x.parent,
          JSON.stringify({ tool: 'workspace_write', path: 'src/total.js', artifactId: art!.id }),
        ],
      );
      await sql(
        `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
        [x.parent],
      );
      await sql(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [x.task]);
    }
    const base = (
      await sql<{ n: number }>(`SELECT coalesce(max(number),0)::int AS n FROM pull_requests`)
    )[0]!.n;
    for (const x of items)
      await sql(
        `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open',now())`,
        [
          A.tenant,
          A.p.company,
          A.repo,
          x.task,
          x.parent,
          base + x.i + 1,
          `https://github.com/acme/insights/pull/${base + x.i + 1}`,
          '1'.repeat(40),
          '0'.repeat(40),
        ],
      );
    return items;
  }
  const handoffCounts = async (parents: string[]) =>
    (
      await sql<{ state: string; n: string }>(
        `SELECT state, count(*) AS n FROM run_handoffs WHERE parent_run_id = ANY($1::uuid[]) GROUP BY state`,
        [parents],
      )
    ).reduce<Record<string, number>>((a, r) => ({ ...a, [r.state]: Number(r.n) }), {});
  const wakeCounts = async (parents: string[]) =>
    (
      await sql<{ state: string; n: string }>(
        `SELECT state, count(*) AS n FROM run_wakes WHERE parent_run_id = ANY($1::uuid[]) GROUP BY state`,
        [parents],
      )
    ).reduce<Record<string, number>>((a, r) => ({ ...a, [r.state]: Number(r.n) }), {});
  const children = async (parents: string[]) =>
    (
      await sql<{ id: string }>(
        `SELECT child_run_id::text AS id FROM run_handoffs WHERE parent_run_id = ANY($1::uuid[]) AND child_run_id IS NOT NULL`,
        [parents],
      )
    ).map((r) => r.id);
  const followups = async (parents: string[]) =>
    (
      await sql<{ id: string }>(
        `SELECT followup_run_id::text AS id FROM run_wakes WHERE parent_run_id = ANY($1::uuid[]) AND followup_run_id IS NOT NULL`,
        [parents],
      )
    ).map((r) => r.id);
  const exactlyOnce = async (items: { mandate: string; parent: string }[]) => {
    const parents = items.map((x) => x.parent);
    const mandates = items.map((x) => x.mandate);
    const [r] = await sql<Record<string, string>>(
      `SELECT
         (SELECT count(*) FROM run_handoffs WHERE parent_run_id = ANY($1::uuid[])) AS handoffs,
         (SELECT count(DISTINCT parent_run_id) FROM run_handoffs WHERE parent_run_id = ANY($1::uuid[])) AS handoff_parents,
         (SELECT count(*) FROM agent_runs WHERE review_of_run_id = ANY($1::uuid[])) AS review_children,
         (SELECT count(*) FROM run_wakes WHERE parent_run_id = ANY($1::uuid[])) AS wakes,
         (SELECT count(*) FROM agent_runs WHERE mandate_id = ANY($2::uuid[]) AND review_of_run_id IS NULL) AS implementing_runs,
         (SELECT count(*) FROM (SELECT mandate_id FROM agent_runs WHERE mandate_id = ANY($2::uuid[]) AND review_of_run_id IS NULL
                                 GROUP BY mandate_id HAVING count(*) <> 2) x) AS mandates_not_two,
         (SELECT count(*) FROM (SELECT run_id, type FROM run_events WHERE run_id IN
             (SELECT id FROM agent_runs WHERE mandate_id = ANY($2::uuid[])) AND type IN ('RUN_STARTED','RUN_COMPLETED','RUN_FAILED')
             GROUP BY run_id, type HAVING count(*) > 1) y) AS duplicated_lifecycle_events`,
      [parents, mandates],
    );
    return r!;
  };

  log(`parked: arranging ${PARKED.join('+')} + drill ${DRILL} mandated objectives`);
  const sets: { m: number; items: Awaited<ReturnType<typeof mandated>> }[] = [];
  for (const m of PARKED) sets.push({ m, items: await mandated(m, `parked-${m}`) });
  const drillItems = DRILL > 0 ? await mandated(DRILL, 'drill') : [];
  await idle?.close();
  idle = undefined;
  // Arranged parents never run (their queue has no worker); keep them out of the samples.
  const arranged = [...sets.flatMap((x) => x.items), ...drillItems].map((x) => x.parent);
  const parkedResults = [];
  for (const { m: M, items: parkedItems } of sets) {
    // Only this set publishes now; the others (and the drill set) publish later.
    // The settle job also claims wakes in the same pass, so children that finish while later
    // handoffs are still being settled would be woken early. Pause the Rust workflow worker while
    // handoffs settle (children queue in Temporal), then resume it and let every review end.
    const paused = await workerPid();
    if (paused) process.kill(paused, 'SIGTERM');
    while (await workerPid()) await sleep(100);
    await publish(parkedItems);
    const parkedParents = parkedItems.map((x) => x.parent);

    log(`parked ${M}: settling handoffs (review children start)`);
    const h0 = Date.now();
    const hs = await settleLoop(async () => {
      const c = await handoffCounts(parkedParents);
      return (c.started ?? 0) + (c.refused ?? 0) >= M;
    });
    const handoffSettleMs = Date.now() - h0;
    const r0 = Date.now();
    extraWorkflowStop = await hostedWorkflows();
    const kids = await children(parkedParents);
    await waitTerminal(kids);
    const kidsDoneMs = Date.now() - r0;
    const kidRuns = await runTimes(kids);
    await sleep(2000);
    // Parked: every review has ended with findings; no wake has been claimed yet.
    const parkedSamp = sampler(A.tenant, arranged);
    const parkedIdle = await idleCost(`idle, ${M} objectives parked`);
    const parkedOcc = await parkedSamp.stop();
    const [parkedState] = await sql<Record<string, string>>(
      `SELECT
       (SELECT count(*) FROM agent_runs WHERE tenant_id = $1 AND state IN ('queued','running')
           AND id <> ALL($2::uuid[])) AS active_runs,
       (SELECT count(*) FROM run_handoffs h WHERE h.parent_run_id = ANY($3::uuid[]) AND h.state = 'started'
           AND NOT EXISTS (SELECT 1 FROM run_wakes w WHERE w.parent_run_id = h.parent_run_id)) AS parked,
       (SELECT count(*) FROM run_wakes WHERE parent_run_id = ANY($3::uuid[])) AS woken`,
      [A.tenant, arranged, parkedParents],
    );
    const parkedOpenWf = await openWorkflows(queue);

    log(`parked ${M}: wake burst`);
    const wakeSamp = sampler(undefined, arranged);
    const wb = streamB(B, `wake ${M}`);
    await sleep(B_INTERVAL * 2);
    const wk0 = Date.now();
    const ws = await settleLoop(async () => {
      const c = await wakeCounts(parkedParents);
      return (c.started ?? 0) + (c.refused ?? 0) >= M;
    }, 2);
    const wakeSettleMs = Date.now() - wk0;
    const fups = await followups(parkedParents);
    const until = Date.now() + TIMEOUT;
    let allStartedMs: number | null = null;
    while (Date.now() < until) {
      const rs = await runTimes(fups);
      if (rs.every((r) => r.started)) {
        allStartedMs = Math.max(...rs.map((r) => r.started!.getTime())) - wk0;
        break;
      }
      await sleep(250);
    }
    await waitTerminal(fups);
    const fupsDoneMs = Date.now() - wk0;
    await wb.stop();
    const wakeOcc = await wakeSamp.stop();
    await waitTerminal(wb.ids, 300_000);
    // Duplicate delivery after the fact: two more concurrent passes change nothing.
    const dupPasses = await Promise.all([settleOnce(), settleOnce()]);
    const fupRuns = await runTimes(fups);
    const wbRuns = await runTimes(wb.ids);
    const wbStages = await stages(wbRuns);
    const fupStages = await stages(fupRuns, 200);
    const parkedOnce = await exactlyOnce(parkedItems);
    parkedResults.push({
      M,
      hs,
      handoffSettleMs,
      kidRuns,
      kidsDoneMs,
      parkedState: parkedState!,
      parkedOpenWf,
      parkedOcc,
      parkedIdle,
      ws,
      wakeSettleMs,
      allStartedMs,
      fupsDoneMs,
      fupRuns,
      wbRuns,
      wbStages,
      fupStages,
      wakeOcc,
      dupPasses,
      parkedOnce,
    });
    log(`parked ${M}: done`);
  }

  // ---- 4. Drill: settle job, API and Rust worker killed mid-burst -----------------------
  const drill: Record<string, unknown> = {};
  if (DRILL > 0) {
    log('drill: handoffs with a killed settle pass and an API + worker kill');
    const dParents = drillItems.map((x) => x.parent);
    const plainTasks = await bounded(
      Array.from({ length: DRILL }, (_, i) => i),
      CONC,
      (i) => readyTask(A, `A drill ${i}`),
    );
    await publish(drillItems);
    drill.killedSettle1 = await settleKilled(150);
    // A plain burst submitted with idempotency keys while the API is killed and restarted.
    const keys = plainTasks.map(() => randomUUID());
    const plainIds: (string | null)[] = new Array(DRILL).fill(null);
    const submit = bounded(plainTasks, 4, async (t, i) => {
      plainIds[i] = await retry(() => startRun(A, t, keys[i]), 120);
    });
    const hsDrill = settleLoop(async () => {
      const c = await handoffCounts(dParents);
      return (c.started ?? 0) + (c.refused ?? 0) >= DRILL;
    });
    await sleep(500);
    const killedApi = await apiPid();
    const killedWorker = await workerPid();
    if (killedApi) process.kill(killedApi, 'SIGKILL');
    if (killedWorker) process.kill(killedWorker, 'SIGKILL');
    const killAt = Date.now();
    drill.killed = { api: killedApi, worker: killedWorker, modelInflightAtKill: model.inflight };
    await sleep(3000);
    await api.restart();
    const rs0 = Date.now();
    extraWorkflowStop = await hostedWorkflows();
    drill.restart = { apiAndWorkerBackMs: Date.now() - rs0, downMs: Date.now() - killAt };
    await submit;
    // Resubmit every plain run once more with its key: still one run per task.
    const again = await bounded(plainTasks, 4, (t, i) => startRun(A, t, keys[i]));
    drill.idempotentResubmitSameIds = again.every((id, i) => id === plainIds[i]);
    drill.handoffLoop = await hsDrill;
    const dKids = await children(dParents);
    drill.plainTerminal = await waitTerminal(plainIds as string[], 600_000);
    drill.kidsTerminal = await waitTerminal(dKids, 600_000);
    drill.plainStates = stateCounts(await runTimes(plainIds as string[]));
    drill.plainFail = failures(await runTimes(plainIds as string[]));
    drill.kidStates = stateCounts(await runTimes(dKids));
    drill.kidFail = failures(await runTimes(dKids));
    const [perTaskRow] = await sql<{ n: string }>(
      `SELECT count(*) AS n FROM (SELECT task_id FROM agent_runs WHERE task_id = ANY($1::uuid[]) GROUP BY task_id HAVING count(*) <> 1) x`,
      [plainTasks],
    );
    drill.tasksWithOtherThanOneRun = Number(perTaskRow!.n);
    drill.coldAfterRestart = await single(B, 'cold after restart');

    log('drill: wakes with a killed settle pass, two concurrent loops and a worker kill');
    drill.killedSettle2 = await settleKilled(150);
    const wDrill = settleLoop(async () => {
      const c = await wakeCounts(dParents);
      return (c.started ?? 0) + (c.refused ?? 0) >= DRILL;
    }, 2);
    await sleep(1000);
    const w2 = await workerPid();
    if (w2) process.kill(w2, 'SIGKILL');
    await sleep(2000);
    extraWorkflowStop = await hostedWorkflows();
    drill.wakeLoop = await wDrill;
    const dF = await followups(dParents);
    drill.followupsTerminal = await waitTerminal(dF, 600_000);
    drill.followupStates = stateCounts(await runTimes(dF));
    drill.followupFail = failures(await runTimes(dF));
    drill.handoffs = await handoffCounts(dParents);
    drill.wakes = await wakeCounts(dParents);
    drill.once = await exactlyOnce(drillItems);
  }

  // ---- Report -------------------------------------------------------------------------
  out('## Configuration (as run)');
  out();
  out(`- date: ${new Date().toISOString()}`);
  out(
    `- machine: ${os.type()} ${os.release()} ${os.arch()}, ${os.cpus().length} CPUs (${os.cpus()[0]?.model ?? '?'}), ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB; Docker Desktop (Postgres, Keycloak, Temporal dev server)`,
  );
  out(
    `- binaries: API ${API_BIN?.replace(process.cwd() + '/', '')}, workflow worker ${WORKER_BIN?.replace(process.cwd() + '/', '')}`,
  );
  out(
    `- worker capacity (fixed): one Rust hosted workflow worker (Temporal Rust SDK default tuner: 100 workflow-task and 100 activity slots per queue, 8 DB connections) + one in-process TypeScript activity host (8 DB connections) with 7 modelStep slots on \`<queue>-model-activities-v1\` and 8 independent startRun slots on \`<queue>-start-activities-v1\` (ADR-0221 addendum)`,
  );
  out(
    `- model: ScriptedModel, ${DELAY} ms per call, one call per run (final answer at once), free`,
  );
  out(
    `- API: one Rust API process, DATABASE_POOL_MAX=${API_POOL}, background jobs off (the settle job is run explicitly as \`aicos-api settle-mandate-handoffs\`, 20 handoffs + 20 wakes per pass, DATABASE_POOL_MAX=2)`,
  );
  out(
    `- admission (ADR-0221): ADMISSION_CAPACITY=${ADMISSION.ADMISSION_CAPACITY}, ADMISSION_HEADROOM=${ADMISSION.ADMISSION_HEADROOM}; the API runs the admission scheduler (ADMISSION_SCHEDULER=true, 250 ms); request→start = agent_runs.created_at → RUN_STARTED; queue→start = admission_requests.queued_at → RUN_STARTED; held = not admitted at its first decision`,
  );
  out(
    `- client: ≤ ${CONC} API requests in flight; tenant B submits one task+run every ${B_INTERVAL} ms`,
  );
  out(
    `- pickup = agent_runs.created_at (queued) → RUN_STARTED event; first model = → MODEL_REQUESTED`,
  );
  out();
  out('## 1. Cold start vs warm (tenant B, one run at a time)');
  out();
  out(
    `Rust worker + TS activity host start (until the ledger queue has a poller): ${workerReadyMs} ms`,
  );
  out();
  out(
    '| run | POST→202 ms | client: POST→RUN_STARTED seen ms | client: POST→MODEL_REQUESTED seen ms | db: queued→RUN_STARTED ms | db: queued→MODEL_REQUESTED ms | state |',
  );
  out('|---|---|---|---|---|---|---|');
  const coldRows = [
    cold,
    ...warm,
    ...(drill.coldAfterRestart ? [drill.coldAfterRestart as typeof cold] : []),
  ];
  for (const r of coldRows)
    out(
      `| ${r.label} | ${r.acceptMs} | ${r.clientStartedMs} | ${r.clientModelMs} | ${r.dbStartedMs} | ${r.dbModelMs} | ${r.state} |`,
    );
  out();
  out(
    `Warm (10 runs) db pickup s: ${qs(q(warm.map((r) => r.dbStartedMs ?? 0)))}; db first model s: ${qs(q(warm.map((r) => r.dbModelMs ?? 0)))} (n: p50 / p95 / max)`,
  );
  out();
  out('## 2. Competing bursts (tenant A burst, tenant B steady stream)');
  out();
  out(
    `B quiet baseline (${quietRuns.length} runs, nothing else running): pickup s ${qs(q(pickups(quietRuns)))}; first model s ${qs(q(firstModel(quietRuns)))}; states ${stateCounts(quietRuns)}`,
  );
  out();
  out(
    '| N (A runs) | A submitted / submit errors | A submit wall s | A drained s | A states | A throughput runs/s (first queued → last ended) | A pickup s n: p50/p95/max | A held arrivals | B request→start s n: p50/p95/max | B queue→start s n: p50/p95/max | B held arrivals | B held: queue→admitted s | B first model s | B states | model calls in flight max / mean (7 model slots) | runs running max | queued max | model-queue backlog max | start-queue backlog max |',
  );
  out('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const b of skippedBursts) out(`| ${b.n} | skipped: ${b.reason} |||||||||||||||||`);
  for (const b of bursts) {
    out(
      `| ${b.n} | ${b.submitted} / ${b.submitErrors.length} | ${(b.submitMs / 1000).toFixed(1)} | ${(b.drainedMs / 1000).toFixed(1)}${b.completed ? '' : ' (timeout)'} | ${b.aStates} | ${b.throughput} (${b.span} s) | ${qs(b.aPickup)} | ${b.aHeld} | ${qs(b.bPickup)} | ${qs(b.bQueue)} | ${b.bHeld} | ${qs(b.bAdmitWait)} | ${qs(b.bModel)} | ${b.bStates} | ${b.occ.inflightMax} / ${b.occ.inflightMean} | ${b.occ.runningMax} | ${b.occ.queuedMax} | ${b.occ.backlogMax} | ${b.occ.startBacklogMax} |`,
    );
  }
  out();
  out('Admission → RUN_STARTED stages (n: p50 / p95 / max):');
  out();
  for (const b of bursts) {
    stageLines(`N=${b.n} tenant B`, b.bStages);
    stageLines(`N=${b.n} tenant A (sampled)`, b.aStages);
  }
  out();
  for (const b of bursts) {
    out(`- N=${b.n} CPU during the burst: ${b.cpuUse}`);
    if (b.aFail || b.submitErrors.length || b.bErrors.length)
      out(
        `- N=${b.n}: A failures: ${b.aFail || 'none'}; submit errors: ${b.submitErrors.slice(0, 3).join(' | ') || 'none'}; B errors: ${b.bErrors.slice(0, 3).join(' | ') || 'none'}`,
      );
  }
  out();
  out('## 3. Parked waits and simultaneous wake');
  out();
  out(
    '| M | handoff settle, workflow worker paused: passes / claimed / s | review children states | children all ended s after worker resumed | parked / active runs / woken | Temporal running workflows on run queue while parked | while parked 30 s: model in flight max, running max, queued max, model calls | wake settle (2 concurrent loops): passes / claimed / s | follow-ups states | all follow-ups RUN_STARTED s | all follow-ups ended s | follow-up pickup s n: p50/p95/max | B request→start during wake n: p50/p95/max | B queue→start during wake n: p50/p95/max | B held arrivals during wake | follow-ups held | model in flight max / mean | extra concurrent passes claimed | exactly once |',
  );
  out('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of parkedResults) {
    out(
      `| ${r.M} | ${r.hs.passes} / ${r.hs.claimed} / ${(r.handoffSettleMs / 1000).toFixed(1)} | ${stateCounts(r.kidRuns)} | ${(r.kidsDoneMs / 1000).toFixed(1)} | ${r.parkedState.parked} / ${r.parkedState.active_runs} / ${r.parkedState.woken} | ${r.parkedOpenWf} | ${r.parkedOcc.inflightMax}, ${r.parkedOcc.runningMax}, ${r.parkedOcc.queuedMax}, ${r.parkedIdle[0]?.modelCalls ?? '-'} | ${r.ws.passes} / ${r.ws.claimed} / ${(r.wakeSettleMs / 1000).toFixed(1)} | ${stateCounts(r.fupRuns)} | ${r.allStartedMs === null ? 'not reached' : (r.allStartedMs / 1000).toFixed(1)} | ${(r.fupsDoneMs / 1000).toFixed(1)} | ${qs(q(pickups(r.fupRuns)))} | ${qs(q(pickups(r.wbRuns)))} | ${qs(q(queueToStart(r.wbRuns)))} | ${held(r.wbRuns)} | ${held(r.fupRuns)} | ${r.wakeOcc.inflightMax} / ${r.wakeOcc.inflightMean} | ${r.dupPasses.map((d) => d.claimed).join(' + ')} | ${r.parkedOnce.handoffs} handoffs for ${r.parkedOnce.handoff_parents} parents, ${r.parkedOnce.review_children} children, ${r.parkedOnce.wakes} wakes, ${r.parkedOnce.implementing_runs} implementing runs, mandates without exactly 2: ${r.parkedOnce.mandates_not_two}, duplicated lifecycle events: ${r.parkedOnce.duplicated_lifecycle_events} |`,
    );
    stageLines(`M=${r.M} tenant B during wake`, r.wbStages);
    stageLines(`M=${r.M} follow-ups (sampled)`, r.fupStages);
    const f = [...r.hs.failed, ...r.ws.failed];
    if (f.length) out(`- M=${r.M} settle failures: ${f.slice(0, 5).join(' | ')}`);
  }
  out();
  out('## 4. Drill (killed settle pass, API + Rust worker SIGKILL and restart mid-burst)');
  out();
  out('```json');
  out(JSON.stringify(drill, null, 2));
  out('```');
  out();
  out('## 5. Idle cost (laptop numbers; 30 s window, CPU% = cputime delta / wall)');
  out();
  out('| state | process | CPU % | RSS MB | model calls in window |');
  out('|---|---|---|---|---|');
  for (const r of [...idleNone, ...parkedResults.flatMap((x) => x.parkedIdle)])
    out(`| ${r.label} | ${r.name} | ${r.cpuPct} | ${r.rssMb} | ${r.modelCalls} |`);
  out();
} catch (e) {
  exitCode = 1;
  log(`FAILED: ${(e as Error).stack ?? String(e)}`);
} finally {
  console.log('\n----- REPORT -----\n' + lines.join('\n'));
  // Idle-queue parents never ran: end their workflows instead of leaving them pending.
  try {
    const wf = await sql<{ workflow_id: string }>(
      `SELECT workflow_id FROM agent_runs WHERE workflow_id IS NOT NULL
         AND (state IN ('queued','running') OR (mandate_id IS NOT NULL AND review_of_run_id IS NULL))`,
    );
    for (const w of wf)
      await tclient.workflow
        .getHandle(w.workflow_id)
        .terminate('burst bench cleanup')
        .catch(() => {});
  } catch {
    /* ignore */
  }
  await extraWorkflowStop?.().catch(() => {});
  for (const pid of await pids(`${WORKER_BIN} --hosted`)) process.kill(pid, 'SIGTERM');
  await Promise.race([worker?.stop().catch(() => {}), sleep(15_000)]);
  await idle?.close().catch(() => {});
  await api.close().catch(() => {});
  await temporal.close();
  await db.drop().catch(() => {});
  process.exit(exitCode);
}
