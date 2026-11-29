import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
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
 * ADR-0155: a private worker stops starting effects at its last confirmed lease deadline, and a
 * replacement worker reconciles whatever it left through verified publication (ADR-0122).
 *
 * Worker A is the real pool client (real renewals, real activities, real Docker sandbox) talking
 * to the real API through a local network stand-in the test controls. The stand-in shortens
 * every grant A sees to 4 s (rewriting `leaseExpiresAt` on lease and renewal answers) so a lost
 * connection expires A's claim within seconds, and can partition A from the control plane. The
 * platform's own 60 s lease is then run out in the database, as the platform would after 60 s,
 * and worker B (a second real pool client on the same token, its own disk, direct connection)
 * takes the next attempt. Real PostgreSQL, Keycloak tokens, Temporal, platform worker, git
 * fixtures.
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
const taskQueue = `lease-deadline-${randomUUID()}`;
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
  const root = mkdtempSync(path.join(tmpdir(), `aicos-lease-${name}-`));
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
/** A suite that runs long enough for a lease to end while it runs. */
const SLOW_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', async () => { await new Promise((r) => setTimeout(r, 12000)); assert.equal(v, 'final'); });",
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
const publishJob = async (runId: string) =>
  (
    await q<{ id: string; attempts: number; status: string }>(
      `SELECT id, attempts, status FROM pool_jobs WHERE run_id = $1 AND kind = 'publish'`,
      [runId],
    )
  )[0];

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
  tenant = await createTenant(alice, 'lease-deadline-tenant');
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
  const ref = `env:${tenantSecretPrefix(tenant)}LD_GH_TOKEN`;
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
        .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Lease deadline' }, h)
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
          slug: 'lease-engineer',
          name: 'lease-engineer',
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

describe.skipIf(!dockerUp)(
  'private execution stops at the last confirmed lease deadline (ADR-0155)',
  () => {
    it('expired between branch creation and pull request creation: no further provider call under the old claim; the replacement reconciles the recorded branch', async () => {
      const { id, s } = await repository('branch-then-expire');
      script = writeOnly();
      const net = await network();
      const calls: Call[] = [];
      let publishJobId = '';
      net.onLease((j) => {
        if (j.kind === 'publish') publishJobId = j.jobId;
      });
      const a = privateWorker('A', net.url, calls, async (method, run) => {
        const r = await run();
        if (method === 'commitToNewBranch') {
          // The connection drops right after the branch was created; A's claim then runs out.
          net.partition();
          await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
        }
        return r;
      });
      const runId = await startRun(id, 'Branch then expire');
      await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
      // Nothing after the branch under A's claim: no read, no pull request.
      await new Promise((r) => setTimeout(r, 1_500));
      const aCalls = calls.filter((c) => c.worker === 'A').map((c) => c.method);
      expect(aCalls.at(-1)).toBe('commitToNewBranch');
      expect(aCalls).not.toContain('openPullRequest');
      expect(aCalls).not.toContain('listBranchPullRequests');
      expect(s.pulls).toHaveLength(0);
      expect(branches(s)).toHaveLength(1);
      expect(
        a.said(
          'the lease ended after provider mutations were sent; the next attempt verifies them',
        ),
      ).toBe(true);

      // The platform's lease runs out; worker B takes the next attempt and reconciles.
      await runOutPlatformLease(publishJobId);
      privateWorker('B', apiUrl, calls);
      const r = await finished(runId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      const bCalls = calls.filter((c) => c.worker === 'B').map((c) => c.method);
      expect(bCalls).not.toContain('commitToNewBranch'); // the recorded branch was verified, kept
      expect(bCalls.filter((m) => m === 'openPullRequest')).toHaveLength(1);
      expect(s.pulls).toHaveLength(1);
      expect(branches(s)).toHaveLength(1);
      expect(s.show(s.pulls[0]?.headSha ?? '', 'src/value.mjs')).toBe(FINAL.trim());
      const opened = (await eventsOf(runId)).filter((e) => e.type === 'PR_OPENED');
      expect(opened).toHaveLength(1);
      expect(opened[0]?.payload).toMatchObject({ recovered: true, testsPassed: true });
      expect(await publishJob(runId)).toMatchObject({ attempts: 2, status: 'completed' });
      // A's calls never resumed after the partition.
      expect(calls.filter((c) => c.worker === 'A').map((c) => c.method)).toEqual(aCalls);
    }, 300_000);

    it('the provider acknowledgement of a created pull request is lost: the uncertainty is kept and the replacement finds the pull request instead of opening another', async () => {
      const { id, s } = await repository('ack-lost');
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
          // Created on the provider; the answer never reaches A and its connection drops.
          net.partition();
          return new Promise(() => undefined);
        }
        return r;
      });
      const runId = await startRun(id, 'Ack lost');
      await until(() => a.said('lease reached its last confirmed deadline', publishJobId));
      expect(s.pulls).toHaveLength(1);
      const warned = a.logs.find(
        (l) =>
          l.msg ===
          'the lease ended after provider mutations were sent; the next attempt verifies them',
      );
      expect(warned?.sent).toContainEqual({ method: 'openPullRequest', acknowledged: false });
      expect(warned?.sent).toContainEqual({ method: 'commitToNewBranch', acknowledged: true });

      await runOutPlatformLease(publishJobId);
      privateWorker('B', apiUrl, calls);
      const r = await finished(runId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      const bCalls = calls.filter((c) => c.worker === 'B').map((c) => c.method);
      expect(bCalls).not.toContain('commitToNewBranch');
      expect(bCalls).not.toContain('openPullRequest');
      expect(s.pulls).toHaveLength(1);
      const opened = (await eventsOf(runId)).filter((e) => e.type === 'PR_OPENED');
      expect(opened).toHaveLength(1);
      expect(opened[0]?.payload).toMatchObject({ recovered: true, number: s.pulls[0]?.number });
      expect(await publishJob(runId)).toMatchObject({ attempts: 2, status: 'completed' });
    }, 300_000);

    it('expired while the pre-publication suite runs in the real sandbox: the container is removed and nothing is published under the old claim', async () => {
      const { id, s } = await repository('expire-in-test', SLOW_TEST);
      script = writeOnly();
      const net = await network();
      const calls: Call[] = [];
      let publishJobId = '';
      // The connection drops as soon as A holds the publication job.
      net.onLease((j) => {
        if (j.kind === 'publish') {
          publishJobId = j.jobId;
          setTimeout(() => net.partition(), 0);
        }
      });
      const a = privateWorker('A', net.url, calls);
      const runId = await startRun(id, 'Expire in test');
      await until(() => a.said('sandbox stopped and removed: the lease ended'));
      expect(a.said('lease reached its last confirmed deadline', publishJobId)).toBe(true);
      const stopped = a.logs.find((l) => l.msg === 'sandbox stopped and removed: the lease ended');
      const container = String(stopped?.container ?? '');
      expect(container).toMatch(/^aicos-sbx-/);
      expect(
        execFileSync(
          'docker',
          ['ps', '-a', '--filter', `name=^/${container}$`, '--format', '{{.Names}}'],
          { encoding: 'utf8' },
        ).trim(),
      ).toBe('');
      // No provider mutation at all under A's claim.
      expect(
        calls
          .filter((c) => c.worker === 'A')
          .map((c) => c.method)
          .filter((m) => ['treeWithChanges', 'commitToNewBranch', 'openPullRequest'].includes(m)),
      ).toEqual([]);
      expect(branches(s)).toHaveLength(0);

      await runOutPlatformLease(publishJobId);
      privateWorker('B', apiUrl, calls);
      const r = await finished(runId);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(s.pulls).toHaveLength(1);
      const opened = (await eventsOf(runId)).filter((e) => e.type === 'PR_OPENED');
      expect(opened).toHaveLength(1);
      expect(opened[0]?.payload).toMatchObject({ testsPassed: true });
      expect(opened[0]?.payload.recovered).toBeUndefined();
    }, 300_000);
  },
);
