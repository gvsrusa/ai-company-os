import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued, WorkerPoolJob } from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0167: a private worker's stop report survives the worker process. Worker A is a separate
 * process (the real pool client and its on-disk stop-report store) behind a network stand-in
 * the test controls: grants A sees are shortened to 3 s, and it can be partitioned, healed, or
 * lose the platform's answer to a stop report. A sends a provider write, is partitioned, stops
 * at its confirmed deadline, persists its report, and is killed (SIGKILL). Worker B finishes the
 * job on attempt 2. A restarted on the same disk delivers the report once (a lost answer is
 * repeated by the next restart and kept once by the platform); the completed job is unchanged.
 * Real PostgreSQL, Keycloak tokens and the HTTPS pool endpoints.
 */
const ROOT = path.resolve(import.meta.dirname, '../..');
let db: TestDatabase;
let api: TestApi;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let apiUrl = '';
const VERSION = PRIVATE_WORKER_REQUIRED;
const GRANT_MS = 3_000;
const cleanups: (() => Promise<void> | void)[] = [];
const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const until = async (what: string, cond: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

async function network() {
  let partitioned = false;
  let loseStopAnswers = false;
  const server: Server = createServer((req, res) => {
    if (partitioned) return void req.socket.destroy();
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        try {
          const upstream = await fetch(new URL(req.url ?? '/', apiUrl), {
            method: req.method,
            headers: {
              authorization: String(req.headers.authorization ?? ''),
              'content-type': 'application/json',
            },
            body: chunks.length ? Buffer.concat(chunks) : undefined,
          });
          const text = await upstream.text();
          const url = req.url ?? '';
          if (partitioned) return void req.socket.destroy();
          // The platform recorded it; its answer never reaches the worker.
          if (loseStopAnswers && url.endsWith('/stopped')) return void req.socket.destroy();
          if (
            upstream.status === 200 &&
            (url === '/v1/worker-pools/jobs/lease' || url.endsWith('/renew'))
          ) {
            const body = JSON.parse(text) as Record<string, unknown>;
            body.leaseExpiresAt = new Date(Date.now() + GRANT_MS).toISOString();
            res.writeHead(200, {
              'content-type': 'application/json',
              date: new Date().toUTCString(),
            });
            return void res.end(JSON.stringify(body));
          }
          res.writeHead(upstream.status, {
            'content-type': upstream.headers.get('content-type') ?? 'application/json',
          });
          res.end(text);
        } catch {
          req.socket.destroy();
        }
      })();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    partition: () => (partitioned = true),
    heal: () => (partitioned = false),
    loseStopAnswers: (v: boolean) => (loseStopAnswers = v),
  };
}

/** Worker A: a separate process with the real pool client and its stop-report directory. */
function workerA(url: string, pool: { id: string; token: string }, stateDir: string) {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(ROOT, 'tests/support/stop-report-worker.ts')],
    {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: process.env.HOME ?? '',
        API_URL: url,
        POOL_TOKEN: pool.token,
        POOL_ID: pool.id,
        STATE_DIR: stateDir,
        VERSION,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let output = '';
  child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (output += d.toString()));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const kill = async () => {
    child.kill('SIGKILL');
    await exited;
  };
  cleanups.push(kill);
  return { output: () => output, kill };
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, {
    env: { POOL_HEARTBEAT_LIMIT_PER_MIN: '5000', POOL_HEARTBEAT_IP_LIMIT_PER_MIN: '20000' },
  });
  await new Promise<void>((r) => api.server.listen(0, '127.0.0.1', r));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'stop-report-restart');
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
}, 120_000);

afterAll(async () => {
  for (const c of cleanups.reverse()) await c();
  await api?.close();
  await db?.drop();
});

describe('stop reports across worker restarts (ADR-0167)', () => {
  it('partitioned after a provider write, killed, restarted after another worker finished: one report on the original attempt, the completed job unchanged', async () => {
    const issued = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'restart' }, h)
          .expect(201)
      ).body,
    );
    const pool = { id: issued.id, token: issued.token ?? '' };
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: VERSION })
      .set('Authorization', `Bearer ${pool.token}`)
      .expect(200);
    const agentId = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'restart-engineer',
            name: 'Restart',
            roleTitle: 'Engineer',
            instructions: 'Change it.',
            allowedTools: ['task_details'],
            modelRoutes: ['test:scripted'],
            workerPoolId: pool.id,
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    const t = (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          {
            title: 'Publish across a restart',
            description: 'Do it.',
            acceptanceCriteria: ['Done'],
          },
          h,
        )
        .expect(201)
    ).body;
    await alice
      .post(
        `/v1/tasks/${t.id}/transitions`,
        { to: 'ready', reason: 'go' },
        { ...h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    const runId = AgentRun.parse(
      (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId }, h).expect(202)).body,
    ).id;
    // The run's publication job, as the platform worker places it.
    const [job] = await q<{ id: string }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 4, 'publish', '{}'::jsonb) RETURNING id`,
      [tenant, p.company, pool.id, runId],
    );
    const jobId = job!.id;
    const stateDir = path.join(mkdtempSync(path.join(tmpdir(), 'aicos-restart-')), 'stop-reports');
    cleanups.push(() => rmSync(path.dirname(stateDir), { recursive: true, force: true }));
    const entries = () => {
      try {
        return readdirSync(stateDir).filter((n) => n.endsWith('.json'));
      } catch {
        return [];
      }
    };
    const reports = () =>
      q<{
        attempt: number;
        lease_id: string;
        reason: string;
        mutations: unknown;
        lease_held_at_receipt: boolean;
      }>(
        `SELECT attempt, lease_id, reason, mutations, lease_held_at_receipt FROM pool_job_stop_reports WHERE job_id = $1`,
        [jobId],
      );

    // 1. A leases attempt 1, sends a provider write, is partitioned and stops at its deadline.
    const net = await network();
    const a1 = workerA(net.url, pool, stateDir);
    await until('the provider write', () => a1.output().includes('WROTE'));
    net.partition();
    const [attempt1] = await q<{ lease_id: string }>(
      `SELECT lease_id FROM pool_job_attempts WHERE job_id = $1 AND attempt = 1`,
      [jobId],
    );
    await until('the persisted report', () => entries().length === 1);
    await until('a failed delivery', () =>
      a1.output().includes('"msg":"lease reached its last confirmed deadline'),
    );
    await a1.kill();
    expect(await reports()).toEqual([]);
    expect(entries()).toHaveLength(1);

    // 2. The platform's lease runs out; worker B finishes the job on attempt 2.
    await q(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [
      jobId,
    ]);
    const leased = await api.anon
      .post('/v1/worker-pools/jobs/lease', { version: VERSION, waitSeconds: 0 })
      .set('Authorization', `Bearer ${pool.token}`);
    expect(leased.status).toBe(200);
    const b = WorkerPoolJob.parse(leased.body);
    expect(b).toMatchObject({ jobId, attempt: 2 });
    await api.anon
      .post(`/v1/worker-pools/jobs/${jobId}/result`, {
        leaseId: b.leaseId,
        result: { status: 'published' },
      })
      .set('Authorization', `Bearer ${pool.token}`)
      .expect(204);
    const done = await q(
      `SELECT status, attempts, lease_id, lease_expires_at, finished_at, result, error_message FROM pool_jobs WHERE id = $1`,
      [jobId],
    );
    expect(done[0]).toMatchObject({ status: 'completed', attempts: 2 });

    // 3. A restarts on the same disk; the platform records the report, but its answer is lost.
    net.heal();
    net.loseStopAnswers(true);
    const a2 = workerA(net.url, pool, stateDir);
    await until('the late report', async () => (await reports()).length === 1);
    await a2.kill();
    expect(entries()).toHaveLength(1); // never acknowledged: kept

    // 4. The next restart repeats it; the platform keeps the first; the entry is dropped.
    net.loseStopAnswers(false);
    const a3 = workerA(net.url, pool, stateDir);
    await until('the acknowledged repeat', () => entries().length === 0);
    await a3.kill();

    expect(await reports()).toEqual([
      {
        attempt: 1,
        lease_id: attempt1!.lease_id,
        reason: 'lease_expired',
        mutations: [{ method: 'commitToNewBranch', acknowledged: true }],
        lease_held_at_receipt: false,
      },
    ]);
    // The completed job and its attempts are exactly as worker B left them.
    expect(
      await q(
        `SELECT status, attempts, lease_id, lease_expires_at, finished_at, result, error_message FROM pool_jobs WHERE id = $1`,
        [jobId],
      ),
    ).toEqual(done);
    expect(
      await q<{ attempt: number; ended_as: string }>(
        `SELECT attempt, ended_as FROM pool_job_attempts WHERE job_id = $1 ORDER BY attempt`,
        [jobId],
      ),
    ).toEqual([
      { attempt: 1, ended_as: 'lease_ran_out' },
      { attempt: 2, ended_as: 'completed' },
    ]);
  }, 120_000);
});
