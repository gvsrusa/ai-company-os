import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunPreview,
  WorkerPoolIssued,
  WorkerPoolList,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED, poolWorkerVersionStatus } from '@aicos/domain';
import { modelRegistry } from '../../apps/worker/src/models.js';
import {
  createPoolActivities,
  PoolJobError,
  type PoolActivities,
  type PoolDeps,
} from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { firstIssue, PoolModelInput } from '../../apps/worker/src/pool-contract.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun } from '../support/runtime.js';
import { startOllamaStub, type OllamaStub } from '../support/ollama-stub.js';

/**
 * ADR-0123: a private pool can be online with a worker too old to run a coding run. The version
 * of the pool's last heartbeat is shown with the required release in the run preview (and the
 * pool list), and a known-old worker is refused by the shared start checks before any run or
 * reservation exists. An unrecognized build string is unknown (not blocking), a stale heartbeat
 * and a revoked pool keep their own reasons, and job-time enforcement stays authoritative: a
 * compatible preview followed by an old worker taking the lease still makes zero model calls.
 * Real PostgreSQL, Keycloak tokens, Temporal, the platform worker and the HTTPS pool job loop;
 * only the Ollama server is a stand-in so that any model call would be seen.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let apiUrl: string;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let stub: OllamaStub;
const stops: (() => Promise<void>)[] = [];
const taskQueue = `pool-version-${randomUUID()}`;
const ROUTE = 'ollama:stub';

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function pool(name: string) {
  return WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
}
const heartbeat = (token: string, version: string) =>
  api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${token}`)
    .expect(200);

async function agent(slug: string, workerPoolId: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Answer the task. /no_think',
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function readyTask(title: string) {
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title, description: 'Do it.', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  return t.id as string;
}
const preview = async (taskId: string, agentId: string, c: ApiClient = alice) =>
  RunPreview.parse(
    await compareApiRead(
      client(native.publicUrl, c === alice ? 'alice@alpha.test' : 'carol@alpha.test'),
      c,
      `/v1/tasks/${taskId}/run-preview?agentId=${agentId}`,
      h,
    ),
  );
const versionReasons = (r: { reasons: { code: string }[] }) =>
  r.reasons.filter((x) => x.code.startsWith('pool_'));
const counts = async () =>
  (
    await q<{ runs: number; reservations: number; jobs: number }>(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
              (SELECT count(*)::int FROM pool_jobs WHERE tenant_id = $1) AS jobs`,
      [tenant],
    )
  )[0]!;

/** A pool worker as released before ADR-0119: it refuses the output allowance field. */
const LegacyPoolModelInput = PoolModelInput.omit({ maxOutputTokens: true }).strict();
function legacyActivities(deps: PoolDeps): PoolActivities {
  const current = createPoolActivities(deps);
  return {
    ...current,
    async poolModelCall(raw, signal) {
      const r = LegacyPoolModelInput.safeParse(raw);
      if (!r.success)
        throw new PoolJobError(
          'PoolInputInvalid',
          `invalid pool job input: ${firstIssue(r.error)}`,
        );
      return current.poolModelCall(raw, signal);
    },
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: taskQueue,
    WORKER_POOLS_ENABLED: 'true',
  });
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  stub = await startOllamaStub(() => ({ content: 'Done.' }));
  stops.push(() => stub.close());
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'pool-version');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'pool-version-other') };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: [ROUTE],
        maxSteps: 4,
        maxToolCalls: 4,
        maxTotalTokens: 2000,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const worker = await startTestWorker(db, taskQueue, modelRegistry(stub.url));
  stops.push(() => worker.stop());
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('private worker version before a run (ADR-0123)', () => {
  it('the released private worker reports a compatible version', async () => {
    // ADR-0136: the release may be newer than the required one (0.5.0 adds bounded reads).
    expect(poolWorkerVersionStatus(PRIVATE_WORKER_VERSION)).toBe('compatible');
  });

  it('an online known-old worker: a useful preview, and a start creates no run or reservation', async () => {
    const pl = await pool('Old box');
    const a = await agent('version-old', pl.id);
    const t = await readyTask('Old worker');
    await heartbeat(pl.token!, 'aicos-private-worker/0.2.9');
    const r = await preview(t, a);
    expect(r.ready).toBe(false);
    expect(r.workerPool).toMatchObject({
      id: pl.id,
      online: true,
      lastVersion: 'aicos-private-worker/0.2.9',
      versionStatus: 'outdated',
      requiredVersion: 'aicos-private-worker/0.4.0',
    });
    const reasons = versionReasons(r);
    expect(reasons).toEqual([
      expect.objectContaining({ code: 'pool_worker_outdated', blocking: true }),
    ]);
    expect(reasons[0]!.message).toContain('aicos-private-worker/0.2.9');
    expect(reasons[0]!.message).toContain(
      'Upgrade every worker of the pool to aicos-private-worker/0.4.0 or later',
    );
    // The auditor reads the same preview.
    expect(versionReasons(await preview(t, a, carol))[0]?.code).toBe('pool_worker_outdated');

    const before = await counts();
    const start = await rustAlice.post(`/v1/tasks/${t}/runs`, { agentId: a }, h).expect(409);
    expect(start.body.code).toBe('pool_worker_outdated');
    expect(start.body.detail).toContain('reported aicos-private-worker/0.2.9');
    expect(start.body.detail).toContain('older than aicos-private-worker/0.4.0');
    expect(await counts()).toEqual(before);
    expect(stub.requests).toEqual([]);
    // Another tenant and an auditor still start nothing.
    await bob.post(`/v1/tasks/${t}/runs`, { agentId: a }, bh).expect(404);
    await carol.post(`/v1/tasks/${t}/runs`, { agentId: a }, h).expect(403);
    const list = WorkerPoolList.parse(
      (await alice.get(`/v1/companies/${p.company}/worker-pools`, h).expect(200)).body,
    );
    expect(list.requiredWorkerVersion).toBe('aicos-private-worker/0.4.0');
    expect(list.items.find((x) => x.id === pl.id)).toMatchObject({ versionStatus: 'outdated' });

    // A compatible heartbeat (numerically later, not lexically) clears the block. ADR-0129: the
    // old version was seen within the online window, so it is still named, without blocking.
    await heartbeat(pl.token!, 'aicos-private-worker/0.10.0');
    const ok = await preview(t, a);
    expect(ok.workerPool).toMatchObject({ versionStatus: 'compatible' });
    expect(versionReasons(ok)).toEqual([
      expect.objectContaining({ code: 'pool_worker_versions_mixed', blocking: false }),
    ]);
    expect(ok.ready).toBe(true);
    // Once the old worker is no longer seen within the window, nothing is reported.
    await q(
      `UPDATE worker_pool_versions SET last_seen_at = now() - interval '10 minutes'
        WHERE pool_id = $1 AND version = 'aicos-private-worker/0.2.9'`,
      [pl.id],
    );
    expect(versionReasons(await preview(t, a))).toEqual([]);
  });

  it('an unrecognized build string is unknown and does not block', async () => {
    const pl = await pool('Custom build');
    const a = await agent('version-custom', pl.id);
    const t = await readyTask('Custom worker');
    for (const v of ['acme-fork/7', 'aicos-private-worker/0.4.0-rc.1']) {
      await heartbeat(pl.token!, v);
      const r = await preview(t, a);
      expect(r.workerPool).toMatchObject({ lastVersion: v, versionStatus: 'unknown' });
      expect(versionReasons(r)).toEqual([
        expect.objectContaining({ code: 'pool_worker_version_unknown', blocking: false }),
      ]);
      expect(r.ready).toBe(true);
    }
  });

  it('a stale heartbeat is offline, not outdated; a revoked pool is revoked', async () => {
    const pl = await pool('Stale box');
    const a = await agent('version-stale', pl.id);
    const t = await readyTask('Stale worker');
    await heartbeat(pl.token!, 'aicos-private-worker/0.1.0');
    await q(`UPDATE worker_pools SET last_seen_at = now() - interval '10 minutes' WHERE id = $1`, [
      pl.id,
    ]);
    const stale = await preview(t, a);
    // The old observation is still shown, but the reason is that nobody is connected.
    expect(stale.workerPool).toMatchObject({ online: false, versionStatus: 'outdated' });
    expect(versionReasons(stale).map((x) => x.code)).toEqual(['pool_offline']);
    await alice.post(`/v1/worker-pools/${pl.id}/revoke`, {}, h).expect(200);
    const revoked = await preview(t, a);
    expect(versionReasons(revoked).map((x) => x.code)).toEqual(['pool_revoked']);
  });

  // ADR-0129: a known-old release no longer leases the model step (see
  // pool-lease-version.api.test.ts); a worker whose version the platform cannot judge still does,
  // and its own job-time refusal stays authoritative.
  it('a compatible preview, then an unrecognized old build takes the lease: the job-time refusal decides, zero model calls', async () => {
    const pl = await pool('Rolling upgrade');
    const a = await agent('version-rolling', pl.id);
    const t = await readyTask('Rolling worker');
    await heartbeat(pl.token!, PRIVATE_WORKER_REQUIRED);
    expect((await preview(t, a)).ready).toBe(true);
    stub.reset();
    const queued = AgentRun.parse(
      (await rustAlice.post(`/v1/tasks/${t}/runs`, { agentId: a }, h).expect(202)).body,
    );
    // Another worker of the pool, an old build with an unrecognized version, leases the job.
    const client = createPoolClient({
      apiUrl,
      token: pl.token!,
      version: 'acme-fork/0.2.0',
      activities: legacyActivities({
        tenantId: tenant,
        modelFor: modelRegistry(stub.url),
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
    const r = AgentRun.parse(
      await waitForRun(
        alice,
        tenant,
        queued.id,
        (x) => x.state !== 'queued' && x.state !== 'running',
        90_000,
      ),
    );
    expect(r).toMatchObject({ state: 'failed' });
    expect(r.failureReason).toMatch(/^PoolWorkerOutdated: pool_worker_outdated:/);
    expect(stub.requests).toEqual([]);
    expect(r.usage).toMatchObject({ steps: 0, promptTokens: 0, completionTokens: 0 });
    // The lease reported the old build's version: the next preview shows it as the last one,
    // while the compatible worker seen within the window keeps the pool usable.
    const after = await preview(await readyTask('After the old lease'), a);
    expect(after.workerPool).toMatchObject({
      lastVersion: 'acme-fork/0.2.0',
      versionStatus: 'compatible',
    });
    expect(after.ready).toBe(true);
  }, 120_000);
});
