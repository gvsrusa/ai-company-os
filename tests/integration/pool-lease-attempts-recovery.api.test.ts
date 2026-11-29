import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, RunLeaseAttempts, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { git } from '../support/git.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';

/**
 * ADR-0162: what is known after a private publication lease expires, end to end. Worker A is the
 * real pool client (real renewals, stop reports, activities and Docker sandbox) behind a network
 * stand-in the test controls: it shortens every grant A sees to 4 s, can lose renewal answers in
 * transit after the platform granted them, can partition A and can heal the partition. Worker B
 * (a second real pool client, direct connection) recovers through verified publication
 * (ADR-0122). The inspector's lease timeline must keep the platform's grants apart from A's own
 * report, accept A's late report once (also when delivered again after recovery) without
 * touching the job or its current lease, and settle the effect only by the verified pull
 * request. Real PostgreSQL, Keycloak tokens, Temporal, platform worker, git fixtures.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const GRANT_MS = 4_000;

let db: TestDatabase;
let api: TestApi;
let apiUrl = '';
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
let agentId = '';
let pool: { id: string; token: string };
const taskQueue = `lease-attempts-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();
const roots: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

type Step = Partial<ModelResponse>;
let script: (step: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script(messages.filter((m) => m.role === 'assistant').length, messages),
  );

/** Provider calls of every worker, in order: who called which method. */
interface Call {
  worker: string;
  method: string;
}
type Hook = (method: string, run: () => Promise<unknown>) => Promise<unknown>;

/** The fixture repository adapter of one worker; `hook` may wrap any call. */
function repoFor(name: string, calls: Call[], hook?: Hook) {
  return (token: string): RepositoryService =>
    new Proxy({} as RepositoryService, {
      get: (_t, prop) =>
        prop === 'provider'
          ? 'github'
          : (owner: string, repo: string, ...rest: unknown[]) => {
              const s = standIns.get(`${owner}/${repo}`);
              if (!s) throw new Error(`no fixture repository ${owner}/${repo}`);
              const svc = s.service(token) as unknown as Record<
                string,
                (...a: unknown[]) => Promise<unknown>
              >;
              const method = String(prop);
              calls.push({ worker: name, method });
              const run = () =>
                (svc[method] as (...a: unknown[]) => Promise<unknown>)(owner, repo, ...rest);
              return hook ? hook(method, run) : run();
            },
    });
}

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ type: string; payload: Record<string, unknown> }>(
    'SELECT type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const until = async (cond: () => boolean | Promise<boolean>, ms = 120_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 100));
  }
};

/**
 * The network between worker A and the control plane. Forwards everything; shortens each lease
 * and renewal grant to GRANT_MS; `partition()` drops every request from then on.
 */
async function network() {
  let partitioned = false;
  /** Renewal answers the platform gave that never reach A (lost in transit). */
  let loseRenewals = false;
  let lostRenewals = 0;
  const leases: { jobId: string; kind: string }[] = [];
  let onLease: ((job: { jobId: string; kind: string }) => void) | null = null;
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
          if (partitioned) return void req.socket.destroy();
          const url = req.url ?? '';
          if (loseRenewals && url.endsWith('/renew') && upstream.status === 200) {
            lostRenewals += 1;
            return void req.socket.destroy();
          }
          const grants = url === '/v1/worker-pools/jobs/lease' || url.endsWith('/renew');
          if (upstream.status === 200 && grants) {
            const body = JSON.parse(text) as Record<string, unknown>;
            body.leaseExpiresAt = new Date(Date.now() + GRANT_MS).toISOString();
            if (typeof body.jobId === 'string' && typeof body.kind === 'string') {
              const job = { jobId: body.jobId, kind: body.kind };
              leases.push(job);
              onLease?.(job);
            }
            res.writeHead(200, {
              'content-type': 'application/json',
              date: new Date().toUTCString(),
            });
            res.end(JSON.stringify(body));
            return;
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
    leases,
    partition: () => (partitioned = true),
    heal: () => (partitioned = false),
    loseRenewals: () => (loseRenewals = true),
    get lostRenewals() {
      return lostRenewals;
    },
    onLease: (f: (job: { jobId: string; kind: string }) => void) => (onLease = f),
    get partitioned() {
      return partitioned;
    },
  };
}

/** A real private worker (pool client + pool activities) with its own disk and a log record. */
function privateWorker(
  name: string,
  url: string,
  calls: Call[],
  hook?: Hook,
): { logs: Record<string, unknown>[]; said: (msg: string, jobId?: string) => boolean } {
  const root = mkdtempSync(path.join(tmpdir(), `aicos-attempts-${name}-`));
  roots.push(root);
  const logs: Record<string, unknown>[] = [];
  const log = pino(
    { level: 'info' },
    { write: (l: string) => void logs.push(JSON.parse(l) as Record<string, unknown>) },
  );
  const client = createPoolClient({
    apiUrl: url,
    token: pool.token,
    version: PRIVATE_WORKER_VERSION,
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => modelFor(),
      log,
      repoFor: repoFor(name, calls, hook),
      testRunners: ['node_test'],
      workspaceRoot: root,
    }),
    log,
    concurrency: 1,
    waitSeconds: 1,
    renewEveryMs: 1_000,
    leaseSafetyMs: 1_000,
    stopReportRetryMs: 250,
    stopReportRetryMaxMs: 1_000,
  });
  const running = client.run();
  cleanups.push(async () => {
    client.stop();
    await running;
  });
  return {
    logs,
    said: (msg, jobId) =>
      logs.some((l) => String(l.msg).startsWith(msg) && (!jobId || l.jobId === jobId)),
  };
}

const VALUE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'final'));",
  '',
].join('\n');
const FINAL = "export const v = 'final';\n";

async function repository(name: string, test = VALUE_TEST) {
  const id = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: `https://github.com/acme/${name}` },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, {
    'src/value.mjs': "export const v = 'base';\n",
    'test/value.test.mjs': test,
    'README.md': 'fixture\n',
  });
  standIns.set(`acme/${name}`, s);
  return { id, s };
}
async function startRun(repositoryId: string, title: string) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      { title, description: 'Change it.', acceptanceCriteria: ['Tests pass'], repositoryId },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.body.id}/runs`, { agentId }, h).expect(202)).body,
  ).id;
}
const finished = async (runId: string) =>
  AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      runId,
      (r) => r.state !== 'queued' && r.state !== 'running',
      240_000,
    ),
  );
/** The platform's own lease of a job runs out (as it would 60 s after the last renewal). */
const runOutPlatformLease = (jobId: string) =>
  q(`UPDATE pool_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [jobId]);
const branches = (s: RepoStandIn) =>
  git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/aicos/')
    .split('\n')
    .filter(Boolean);
/** write FINAL → final answer (the publication runs the suite). */
const writeOnly = () => (step: number) =>
  step === 0
    ? {
        toolCalls: [
          // ADR-0159: a whole-file replacement names the revision it replaces.
          call('workspace_write', {
            path: 'src/value.mjs',
            content: FINAL,
            revision: fileRevision("export const v = 'base';\n"),
          }),
        ],
      }
    : { content: 'Done.' };

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  worker = await startTestWorker(db, taskQueue, modelFor, {
    repoFor: repoFor('platform', []),
    poolPickupSeconds: 30,
  });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'lease-attempts-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write', 'workspace_list'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 10,
        maxToolCalls: 10,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}LA_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  connection = (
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
  const issued = WorkerPoolIssued.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Lease attempts' }, h)
        .expect(201)
    ).body,
  );
  pool = { id: issued.id, token: issued.token ?? '' };
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: PRIVATE_WORKER_VERSION })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'lease-attempts-engineer',
          name: 'lease-attempts-engineer',
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list'],
          modelRoutes: ['test:scripted'],
          workerPoolId: pool.id,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await Promise.resolve(c()).catch(() => undefined);
});

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const leases = async (runId: string) =>
  RunLeaseAttempts.parse(
    (await alice.get(`/v1/agent-runs/${runId}/lease-attempts`, h).expect(200)).body,
  );
const stopReports = (jobId: string) =>
  q<{ attempt: number; lease_id: string; mutations: unknown }>(
    'SELECT attempt, lease_id, mutations FROM pool_job_stop_reports WHERE job_id = $1',
    [jobId],
  );
const jobState = async (jobId: string) =>
  (
    await q(
      'SELECT status, attempts, lease_id, lease_expires_at, finished_at FROM pool_jobs WHERE id = $1',
      [jobId],
    )
  )[0];

describe.skipIf(!dockerUp)(
  'lease timeline after a private publication lease expires (ADR-0162)',
  () => {
    it('renewal answers lost in transit, then a partition between branch and pull request creation: the late report is one historical observation and the next worker’s verified pull request settles it', async () => {
      const { id, s } = await repository('attempts-branch');
      script = writeOnly();
      const net = await network();
      const calls: Call[] = [];
      let publishJobId = '';
      net.onLease((j) => {
        if (j.kind === 'publish') publishJobId = j.jobId;
      });
      const a = privateWorker('A', net.url, calls, async (method, run) => {
        if (method === 'commitToNewBranch') net.loseRenewals();
        const r = await run();
        if (method === 'commitToNewBranch') {
          // Renewals still reach the platform (granted) but their answers are lost; then the
          // connection drops right after the branch was created.
          await until(() => net.lostRenewals >= 1, 30_000);
          net.partition();
          await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
        }
        return r;
      });
      const runId = await startRun(id, 'Attempts branch then expire');
      await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
      const aLease =
        (
          await q<{ lease_id: string }>(
            'SELECT lease_id FROM pool_job_attempts WHERE job_id = $1 AND attempt = 1',
            [publishJobId],
          )
        )[0]?.lease_id ?? '';
      // Partitioned and silent: the stop is unconfirmed until A can report.
      await runOutPlatformLease(publishJobId);
      let t = await leases(runId);
      let job = t.jobs.find((j) => j.jobId === publishJobId);
      expect(job?.timeline[0]).toMatchObject({ attempt: 1, lease: 'ran_out', stop: 'unconfirmed' });
      expect(job?.externalEffect).toBe('unverified');
      expect(await stopReports(publishJobId)).toEqual([]);

      privateWorker('B', apiUrl, calls);
      const r = await finished(runId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      const settled = await jobState(publishJobId);
      expect(settled).toMatchObject({ status: 'completed', attempts: 2 });

      // A reconnects after the recovery and delivers its report (retried until accepted).
      net.heal();
      await until(async () => (await stopReports(publishJobId)).length === 1, 60_000);
      await until(() => a.said('stop report delivered'), 10_000);
      // Delivered again (an old copy): still one observation, nothing else changes.
      const again = await api.anon
        .post(`/v1/worker-pools/jobs/${publishJobId}/stopped`, {
          leaseId: aLease,
          reason: 'lease_expired',
          confirmedLeaseExpiresAt: null,
          mutations: [],
        })
        .set('Authorization', `Bearer ${pool.token}`)
        .expect(200);
      expect(again.body).toEqual({ outcome: 'duplicate' });
      expect(await stopReports(publishJobId)).toHaveLength(1);
      expect(await jobState(publishJobId)).toEqual(settled);

      t = await leases(runId);
      job = t.jobs.find((j) => j.jobId === publishJobId);
      const [first, second] = job?.timeline ?? [];
      expect(first).toMatchObject({ attempt: 1, lease: 'ran_out', stop: 'reported' });
      expect(first?.renewalsGranted).toBeGreaterThanOrEqual(1);
      // The platform's last grant is later than anything A confirmed: the lost answers show.
      expect(Date.parse(first?.workerStop?.confirmedUntil ?? '')).toBeLessThan(
        Date.parse(first?.grantedUntil ?? ''),
      );
      expect(first?.workerStop).toMatchObject({
        reason: 'lease_expired',
        leaseHeldAtReceipt: false,
        // The branch was created on the provider, but its answer reached A only after A's
        // deadline (the partition held it): A honestly reports it unacknowledged.
        mutations: [
          { method: 'treeWithChanges', acknowledged: true },
          { method: 'commitToNewBranch', acknowledged: false },
        ],
      });
      expect(second).toMatchObject({ attempt: 2, lease: 'completed', stop: 'not_applicable' });
      expect(job?.externalEffect).toBe('verified');
      expect(job?.publication).toMatchObject({
        outcome: 'pull_request',
        number: s.pulls[0]?.number,
        verified: true,
        recovered: true,
      });
      // One pull request, one branch.
      expect(s.pulls).toHaveLength(1);
      expect(branches(s)).toHaveLength(1);
      expect((await eventsOf(runId)).filter((e) => e.type === 'PR_OPENED')).toHaveLength(1);
    }, 300_000);

    it('the acknowledgement of a created pull request is lost: A reports it unacknowledged; B finds it and opens none', async () => {
      const { id, s } = await repository('attempts-ack');
      script = writeOnly();
      const net = await network();
      const calls: Call[] = [];
      let publishJobId = '';
      net.onLease((j) => {
        if (j.kind === 'publish') publishJobId = j.jobId;
      });
      const a = privateWorker('A', net.url, calls, async (method, run) => {
        const r = await run();
        if (method === 'openPullRequest') {
          net.partition();
          return new Promise(() => undefined);
        }
        return r;
      });
      const runId = await startRun(id, 'Attempts ack lost');
      await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
      await runOutPlatformLease(publishJobId);
      privateWorker('B', apiUrl, calls);
      const r = await finished(runId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      net.heal();
      await until(async () => (await stopReports(publishJobId)).length === 1, 60_000);
      const [job] = (await leases(runId)).jobs.filter((j) => j.jobId === publishJobId);
      expect(job?.timeline[0]?.workerStop?.mutations).toEqual([
        { method: 'treeWithChanges', acknowledged: true },
        { method: 'commitToNewBranch', acknowledged: true },
        { method: 'openPullRequest', acknowledged: false },
      ]);
      expect(job?.externalEffect).toBe('verified');
      expect(job?.publication).toMatchObject({ recovered: true, number: s.pulls[0]?.number });
      expect(calls.filter((c) => c.worker === 'B').map((c) => c.method)).not.toContain(
        'openPullRequest',
      );
      expect(s.pulls).toHaveLength(1);
    }, 300_000);
  },
);
