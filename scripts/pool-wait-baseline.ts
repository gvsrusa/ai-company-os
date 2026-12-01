/**
 * ADR-0196 (W1, the baseline part of 1d): measures where private pool jobs spend their time
 * before any scheduling change. Runs the same fixed-capacity workload against three pools of one
 * company and prints the configuration, phase counts, p50/p95/max of each phase and the hosted
 * activity slot-seconds the jobs occupied, read back from the durable phase records
 * (`pool_job_phases`).
 *
 *   fast        POOL_FAST_WORKERS workers answer each job at once
 *   slow        POOL_SLOW_WORKERS workers hold each job POOL_SLOW_MS (renewing once) first
 *   unavailable the pool heartbeats once (so runs start) and never leases: every job times out
 *
 * Everything is local and real: a fresh PostgreSQL database, the Rust API, Keycloak tokens,
 * Temporal and the platform worker of the test harness (TypeScript activities by default; set
 * AICOS_TEST_NATIVE_WORKFLOWS=true for the Rust workflow worker). Pool workers are plain HTTP
 * clients of the pool protocol in this process that return a scripted model answer, so the
 * numbers measure the platform's waiting, not a model.
 *
 * Usage (infrastructure up):
 *   pnpm exec tsx --tsconfig scripts/pool-wait-baseline.tsconfig.json scripts/pool-wait-baseline.ts
 * Settings: POOL_BASELINE_JOBS (10 per profile), POOL_PICKUP_SECONDS (5), POOL_FAST_WORKERS (2),
 * POOL_SLOW_WORKERS (1), POOL_SLOW_MS (2000).
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued, WorkerPoolJob } from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { modelRegistry } from '../apps/worker/src/models.js';
import { createTestDatabase } from '../tests/support/db.js';
import { createTenant, type ApiClient } from '../tests/support/api.js';
import { startRustApi } from '../tests/support/native-api.js';
import { seedPortfolio } from '../tests/support/catalog.js';
import { startTestWorker } from '../tests/support/runtime.js';

const int = (name: string, fallback: number) => {
  const v = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(v) || v < 0) throw new Error(`invalid ${name}`);
  return v;
};
const JOBS = int('POOL_BASELINE_JOBS', 10);
const PICKUP_SECONDS = int('POOL_PICKUP_SECONDS', 5);
const FAST_WORKERS = int('POOL_FAST_WORKERS', 2);
const SLOW_WORKERS = int('POOL_SLOW_WORKERS', 1);
const SLOW_MS = int('POOL_SLOW_MS', 2000);
const VERSION = PRIVATE_WORKER_REQUIRED;
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const NATIVE = process.env.AICOS_TEST_NATIVE_WORKFLOWS === 'true';
/** The platform worker's activity slots per task queue (apps/worker/src/worker.ts). */
const PLATFORM_SLOTS = NATIVE ? 'Rust workflow worker defaults' : '8 per task queue';

const scripted = (content: string) => ({
  ok: true,
  adapter: { id: 'scripted-test@1', provider: 'test', model: 'scripted' },
  response: { content, toolCalls: [], promptTokens: 3, completionTokens: 2, durationMs: 1 },
  latencyMs: 1,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Phase {
  job_id: string;
  run_id: string;
  phase: string;
  at: Date;
  duration_ms: string | null;
  polls: number | null;
  detail: string | null;
}

function quantiles(values: number[]) {
  if (values.length === 0) return { n: 0, p50: '-', p95: '-', max: '-' };
  const s = [...values].sort((a, b) => a - b);
  // Nearest rank.
  const rank = (q: number) => s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] ?? 0;
  const f = (ms: number) => (ms / 1000).toFixed(3);
  return { n: s.length, p50: f(rank(0.5)), p95: f(rank(0.95)), max: f(rank(1)) };
}

const db = await createTestDatabase();
const taskQueue = `pool-baseline-${randomUUID()}`;
const api = await startRustApi(db, {
  taskQueue,
  env: {
    WORKER_POOLS_ENABLED: 'true',
    POOL_HEARTBEAT_LIMIT_PER_MIN: '10000',
    POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '100000',
  },
});
const worker = await startTestWorker(db, taskQueue, modelRegistry(OLLAMA), {
  poolPickupSeconds: PICKUP_SECONDS,
});
const stops: (() => Promise<void>)[] = [];
try {
  const alice: ApiClient = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'pool-baseline');
  const p = await seedPortfolio(alice, tenant);
  const h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);

  const pool = async (name: string) => {
    const issued = WorkerPoolIssued.parse(
      (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
    );
    const token = issued.token ?? '';
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: VERSION })
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const agentId = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: name,
            name,
            roleTitle: 'Analyst',
            instructions: 'Answer in one short sentence.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
            workerPoolId: issued.id,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    return { id: issued.id, token, agentId };
  };

  /** `workers` pool workers, each leasing one job at a time over HTTP and answering it. */
  const drive = (token: string, workers: number, holdMs: number) => {
    let stopped = false;
    const auth = { Authorization: `Bearer ${token}` };
    const loop = async () => {
      while (!stopped) {
        const r = await api.anon
          .post('/v1/worker-pools/jobs/lease', { version: VERSION, waitSeconds: 2 })
          .set(auth);
        if (r.status === 204) continue;
        if (r.status !== 200) throw new Error(`lease failed ${r.status}`);
        const job = WorkerPoolJob.parse(r.body);
        if (holdMs > 0) {
          await sleep(holdMs / 2);
          await api.anon
            .post(`/v1/worker-pools/jobs/${job.jobId}/renew`, { leaseId: job.leaseId })
            .set(auth);
          await sleep(holdMs / 2);
        }
        await api.anon
          .post(`/v1/worker-pools/jobs/${job.jobId}/result`, {
            leaseId: job.leaseId,
            result: scripted('Baseline answer.'),
          })
          .set(auth);
      }
    };
    const running = Array.from({ length: workers }, loop);
    stops.push(async () => {
      stopped = true;
      await Promise.allSettled(running);
    });
  };

  const profile = async (name: string, workers: number, holdMs: number) => {
    const pl = await pool(`baseline-${name}`);
    const tasks: { id: string; version: number }[] = [];
    for (let i = 0; i < JOBS; i++) {
      const t = (
        await alice
          .post(
            `/v1/projects/${p.analyticsProject}/tasks`,
            {
              title: `Baseline ${name} ${i}`,
              description: 'Answer briefly.',
              acceptanceCriteria: ['One sentence'],
            },
            h,
          )
          .expect(201)
      ).body;
      await alice
        .post(
          `/v1/tasks/${t.id}/transitions`,
          { to: 'ready', reason: 'baseline' },
          { ...h, 'If-Match': `"${t.version}"` },
        )
        .expect(200);
      tasks.push(t);
    }
    if (workers > 0) drive(pl.token, workers, holdMs);
    const started = Date.now();
    // The whole workload is submitted at once; the platform's fixed slots absorb it.
    const runs = await Promise.all(
      tasks.map(async (t) => {
        const r = await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: pl.agentId }, h);
        if (r.status !== 202) throw new Error(`run start ${r.status}: ${JSON.stringify(r.body)}`);
        return AgentRun.parse(r.body).id;
      }),
    );
    const states: Record<string, number> = {};
    for (const id of runs) {
      for (;;) {
        const r = AgentRun.parse((await alice.get(`/v1/agent-runs/${id}`, h).expect(200)).body);
        if (r.state !== 'queued' && r.state !== 'running') {
          states[r.state] = (states[r.state] ?? 0) + 1;
          break;
        }
        await sleep(250);
      }
    }
    const wallMs = Date.now() - started;
    await stops.pop()?.();
    // Let the last observations commit.
    await sleep(1000);
    const phases = (
      await db.su.query<Phase>(
        `SELECT job_id, run_id, phase, at, duration_ms, polls, detail FROM pool_job_phases
          WHERE run_id = ANY($1::uuid[]) ORDER BY at, id`,
        [runs],
      )
    ).rows;
    const durations = (names: string[]) =>
      phases
        .filter((x) => names.includes(x.phase) && x.duration_ms !== null)
        .map((x) => Number(x.duration_ms));
    const counts: Record<string, number> = {};
    for (const x of phases) {
      const key = x.phase + (x.detail && x.phase !== 'observed' ? `:${x.detail}` : '');
      counts[key] = (counts[key] ?? 0) + 1;
    }
    // Slot-seconds: from a job being queued until the hosted activity stopped waiting for it
    // (it observed the finished job, timed out waiting for pickup, or cancelled it).
    const byJob = new Map<string, Phase[]>();
    for (const x of phases) byJob.set(x.job_id, [...(byJob.get(x.job_id) ?? []), x]);
    let slotMs = 0;
    const occupancy: number[] = [];
    for (const list of byJob.values()) {
      const queued = list.find((x) => x.phase === 'queued');
      const end = list.find((x) => ['observed', 'pickup_timeout'].includes(x.phase));
      if (!queued || !end) continue;
      const ms = end.at.getTime() - queued.at.getTime();
      slotMs += ms;
      occupancy.push(ms);
    }
    const polls = phases.reduce((n, x) => n + (x.polls ?? 0), 0);
    return {
      name,
      workers,
      holdMs,
      runs: runs.length,
      jobs: byJob.size,
      states,
      wallMs,
      counts,
      pickup: quantiles(durations(['leased', 'pickup_timeout'])),
      held: quantiles(durations(['completed', 'failed', 'cancelled', 'lease_ran_out'])),
      observation: quantiles(durations(['observed'])),
      occupancy: quantiles(occupancy),
      slotSeconds: (slotMs / 1000).toFixed(1),
      polls,
    };
  };

  const results = [
    await profile('fast', FAST_WORKERS, 0),
    await profile('slow', SLOW_WORKERS, SLOW_MS),
    await profile('unavailable', 0, 0),
  ];
  const metrics = await (await fetch(api.managementUrl + '/metrics')).text();

  const lines: string[] = [];
  const out = (s = '') => lines.push(s);
  out('## Configuration');
  out();
  out(`- date: ${new Date().toISOString()}`);
  out(
    `- machine: ${os.type()} ${os.release()} ${os.arch()}, ${os.cpus().length} CPUs (${os.cpus()[0]?.model ?? '?'}), ${(os.totalmem() / 2 ** 30).toFixed(0)} GiB`,
  );
  out(
    `- platform worker: ${NATIVE ? 'Rust workflow worker' : 'TypeScript worker'} (${PLATFORM_SLOTS})`,
  );
  out(`- runs per profile: ${JOBS}, submitted at once; one model_step pool job per run`);
  out(`- pickup timeout: ${PICKUP_SECONDS} s; hosted activity poll interval: 500 ms`);
  out(
    `- fast: ${FAST_WORKERS} worker(s), answer at once; slow: ${SLOW_WORKERS} worker(s), hold ${SLOW_MS} ms (one renewal); unavailable: no worker leases`,
  );
  out(`- lease long-poll: waitSeconds 2 (API polls the database every 500 ms)`);
  out();
  out('## Results (seconds; p50 / p95 / max over phases with a duration)');
  out();
  out(
    '| profile | runs | run states | wall s | pickup wait n, p50/p95/max | lease held n, p50/p95/max | observation lag n, p50/p95/max | slot occupancy per job p50/p95/max | slot-seconds | polls |',
  );
  out('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of results) {
    const q = (x: ReturnType<typeof quantiles>) => `${x.n}: ${x.p50} / ${x.p95} / ${x.max}`;
    out(
      `| ${r.name} | ${r.runs} | ${Object.entries(r.states)
        .map(([k, v]) => `${k} ${v}`)
        .join(
          ', ',
        )} | ${(r.wallMs / 1000).toFixed(1)} | ${q(r.pickup)} | ${q(r.held)} | ${q(r.observation)} | ${r.occupancy.p50} / ${r.occupancy.p95} / ${r.occupancy.max} | ${r.slotSeconds} | ${r.polls} |`,
    );
  }
  out();
  out('## Phase counts');
  out();
  for (const r of results)
    out(
      `- ${r.name}: ${Object.entries(r.counts)
        .map(([k, v]) => `${k} ${v}`)
        .join(', ')}`,
    );
  out();
  out('## /metrics (aicos_pool_*), after all profiles');
  out();
  out('```');
  for (const l of metrics.split('\n'))
    if (l.startsWith('aicos_pool_') && !l.includes('_bucket{')) out(l);
  out('```');
  console.log(lines.join('\n'));
} finally {
  for (const s of stops) await s();
  await worker.stop();
  await api.close();
  await db.drop();
}
