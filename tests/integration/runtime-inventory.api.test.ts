import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelResponse } from '@aicos/agent-runtime';
import {
  ExecutionPolicy,
  RuntimeExposure,
  WorkerInstallationList,
  WorkerPoolHeartbeatResult,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { TEST_RUNNER_SPECS } from '@aicos/domain';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { githubRepositoryTransport } from '../support/github-transport.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0204: what executed each sandboxed job is recorded for the run (sandbox image digest, test
 * runner, container engine, container runtime, host kernel, as the engine reports them); an
 * operator retires a component with the one-shot CLI (never through a tenant API) and no new
 * sandboxed job starts on it; members list their company's runs that executed it; private hosts
 * report their components with the heartbeat and unknown inventory stays `null`. Real
 * PostgreSQL, Keycloak tokens, Temporal, the Rust API and hosted workflows, the REAL Docker
 * sandbox on a real git fixture behind a GitHub stand-in; only the model is scripted.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const IMAGE = TEST_RUNNER_SPECS.node_test.image;

let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker | undefined;
let transport: Awaited<ReturnType<typeof githubRepositoryTransport>>;
let alice: ApiClient; // owner
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `runtime-inventory-${randomUUID()}`;
const standIns = new Map<string, RepoStandIn>();

const PASSING = {
  'test/math.test.mjs':
    "import test from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1 + 1, 2));\n",
};

type Step = Partial<ModelResponse>;
/** Each run calls run_tests once, then answers. */
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    const step = messages.filter((m) => m.role === 'assistant').length;
    const answer: Step =
      step === 0 ? { content: '', toolCalls: [call('run_tests')] } : { content: 'Tested.' };
    return { ...answer, promptTokens: 10, completionTokens: 10 };
  });
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const code = async (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
/** A transaction as one database role with the given session context, always rolled back. */
async function as<T>(
  role: 'aicos_worker' | 'app_runtime',
  ctx: Record<string, string>,
  fn: (c: pg.Client) => Promise<T>,
): Promise<T> {
  const c = new pg.Client({ connectionString: pgUrl(role, db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    for (const [k, v] of Object.entries(ctx))
      await c.query('SELECT set_config($1, $2, true)', [k, v]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    await c.end();
  }
}
const operator = (args: string[], ownerUrl = db.ownerUrl) =>
  runNativeJob(db.runtimeUrl, args, { DATABASE_OWNER_URL: ownerUrl }) as unknown as Promise<
    Record<string, string>
  >;
const exposure = (query: string, c: ApiClient = alice, headers = h) =>
  c.get(`/v1/companies/${p.company}/runtime-exposure?${query}`, headers);
const components = (runId: string) =>
  q<{ kind: string; version: string; executor: string; seq: number }>(
    'SELECT kind, version, executor, seq FROM run_runtime_components WHERE run_id = $1 ORDER BY kind',
    [runId],
  );

async function startRun(title: string) {
  const task = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        {
          title,
          description: 'Run the tests.',
          acceptanceCriteria: ['Tests pass'],
          repositoryId: ids.repo,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  await alice
    .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  const run = (
    await alice
      .post(
        `/v1/tasks/${task}/runs`,
        { agentId: ids.tester },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(202)
  ).body.id as string;
  await waitForRun(
    alice,
    tenant,
    run,
    (r) => r.state !== 'queued' && r.state !== 'running',
    240_000,
  );
  return { task, run };
}
const toolEvents = (runId: string) =>
  q<{ type: string; payload: Record<string, unknown> }>(
    `SELECT type, payload FROM run_events WHERE run_id = $1 AND payload->>'tool' = 'run_tests' ORDER BY seq`,
    [runId],
  );

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  transport = await githubRepositoryTransport(repoFor);
  api = await startRustApi(db, {
    taskQueue,
    env: { ...transport.env, WORKER_POOLS_ENABLED: 'true' },
  });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'runtime-inventory');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'runtime-inventory-other') };
  p = await seedPortfolio(alice, tenant);
  const ref = `env:${tenantSecretPrefix(tenant)}INVENTORY_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  // The API and the workflows resolve the repository token from their own environment.
  await api.restart();
  if (dockerUp)
    worker = await startTestWorker(db, taskQueue, modelFor, { transportEnv: transport.env });
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_list', 'run_tests'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  ids.connection = (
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
    [ids.connection],
  );
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/inventory' },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  standIns.set('acme/inventory', repoStandIn('acme', 'inventory', PASSING));
  ids.tester = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'tester',
          name: 'Tester',
          roleTitle: 'Engineer',
          instructions: 'Run the tests.',
          allowedTools: ['workspace_read', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 300_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await transport?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('operator retirement is not a tenant capability (ADR-0204)', () => {
  it('no tenant API writes retirements and neither runtime role can', async () => {
    await alice
      .post('/v1/runtime-retirements', { kind: 'browser', version: '1', reason: 'x' }, h)
      .expect(404);
    for (const role of ['app_runtime', 'aicos_worker'] as const) {
      expect(
        await code(
          as(role, { 'app.tenant_id': tenant }, (c) =>
            c.query(
              `INSERT INTO runtime_retirements (kind, version, reason) VALUES ('browser','1','x')`,
            ),
          ),
        ),
      ).toBe('42501');
      expect(
        await code(
          as(role, { 'app.tenant_id': tenant }, (c) =>
            c.query(`UPDATE runtime_retirements SET unretired_at = now()`),
          ),
        ),
      ).toBe('42501');
    }
    // The CLI on the runtime role is refused by the database, not by convention.
    await expect(
      operator(
        ['retire-runtime', '--kind', 'browser', '--version', '1', '--reason', 'x'],
        db.runtimeUrl,
      ),
    ).rejects.toThrow(/permission denied/);
    // Unknown kinds and missing reasons are refused before connecting.
    await expect(
      operator(['retire-runtime', '--kind', 'nope', '--version', '1', '--reason', 'x']),
    ).rejects.toThrow(/--kind must be one of/);
    await expect(
      operator(['retire-runtime', '--kind', 'browser', '--version', '1']),
    ).rejects.toThrow(/usage/);
    expect(await q('SELECT 1 FROM runtime_retirements')).toEqual([]);
  });

  it('retires once, keeps history and lifts a retirement once', async () => {
    const first = await operator([
      'retire-runtime',
      ...['--kind', 'host_kernel', '--version', '5.10.0-old', '--reason', 'CVE-2026-0001'],
    ]);
    expect(first).toMatchObject({ status: 'retired', kind: 'host_kernel', version: '5.10.0-old' });
    const again = await operator([
      'retire-runtime',
      ...['--kind', 'host_kernel', '--version', '5.10.0-old', '--reason', 'again'],
    ]);
    expect(again).toMatchObject({ status: 'already_retired', id: first.id });
    expect(
      await operator(['unretire-runtime', '--kind', 'host_kernel', '--version', '5.10.0-old']),
    ).toMatchObject({ status: 'unretired', id: first.id });
    expect(
      await operator(['unretire-runtime', '--kind', 'host_kernel', '--version', '5.10.0-old']),
    ).toMatchObject({ status: 'not_retired' });
    const rows = await q<{ reason: string; lifted: boolean }>(
      `SELECT reason, unretired_at IS NOT NULL AS lifted FROM runtime_retirements WHERE version = '5.10.0-old'`,
    );
    expect(rows).toEqual([{ reason: 'CVE-2026-0001', lifted: true }]);
    // A lifted retirement is history: it never changes again.
    expect(
      await code(
        q(`UPDATE runtime_retirements SET reason = 'rewritten' WHERE version = '5.10.0-old'`),
      ),
    ).toBe('23514');
  });
});

describe('private hosts report their components with the heartbeat (ADR-0204)', () => {
  it('records the inventory, marks retired components, and keeps never-reported hosts unknown', async () => {
    const pool = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'Hosts' }, h)
          .expect(201)
      ).body,
    );
    const beat = (body: object) =>
      api.anon
        .post('/v1/worker-pools/heartbeat', body)
        .set('Authorization', `Bearer ${pool.token}`);
    const list = async () =>
      WorkerInstallationList.parse(
        (await alice.get(`/v1/worker-pools/${pool.id}/installations`, h).expect(200)).body,
      );
    // An older worker heartbeats without components: unknown inventory, no retirements sent.
    const plain = WorkerPoolHeartbeatResult.parse(
      (await beat({ version: 'aicos-private-worker/1.0.0' }).expect(200)).body,
    );
    expect(plain.retiredRuntimes).toBeUndefined();
    expect((await list()).sharedTokenRuntimeInventory).toBeNull();
    await operator([
      'retire-runtime',
      ...['--kind', 'host_kernel', '--version', '6.1.0-vulnerable', '--reason', 'CVE-2026-0002'],
    ]);
    const reported = WorkerPoolHeartbeatResult.parse(
      (
        await beat({
          version: 'aicos-private-worker/1.1.0',
          runtime: {
            components: [
              { kind: 'host_kernel', version: '6.1.0-vulnerable' },
              { kind: 'sandbox_image', version: IMAGE },
            ],
          },
        }).expect(200)
      ).body,
    );
    expect(reported.retiredRuntimes).toContainEqual({
      kind: 'host_kernel',
      version: '6.1.0-vulnerable',
      reason: 'CVE-2026-0002',
    });
    const inv = (await list()).sharedTokenRuntimeInventory;
    expect(inv?.components).toEqual([
      { kind: 'host_kernel', version: '6.1.0-vulnerable', retired: true },
      { kind: 'sandbox_image', version: IMAGE, retired: false },
    ]);
    // Malformed reports are refused and record nothing.
    for (const runtime of [
      { components: [{ kind: 'firmware', version: '1' }] },
      { components: [{ kind: 'host_kernel', version: '' }] },
      { components: [], extra: true },
      { components: Array.from({ length: 17 }, () => ({ kind: 'host_kernel', version: '1' })) },
    ])
      await beat({ version: 'aicos-private-worker/1.1.0', runtime }).expect(400);
    expect((await list()).sharedTokenRuntimeInventory?.components).toHaveLength(2);
    // Another organization cannot read the pool.
    await bob.get(`/v1/worker-pools/${pool.id}/installations`, bh).expect(404);
    await operator(['unretire-runtime', '--kind', 'host_kernel', '--version', '6.1.0-vulnerable']);
  });
});

describe.skipIf(!dockerUp)(
  'inventory of executed jobs and refusal of retired components (ADR-0204)',
  () => {
    it('records what executed a real sandboxed test run for that run', async () => {
      const { run } = await startRun('Run the inventory tests');
      ids.run = run;
      const events = await toolEvents(run);
      expect(events.map((e) => e.type)).toContain('TOOL_SUCCEEDED');
      const rows = await components(run);
      expect(rows.map((r) => r.kind)).toEqual([
        'container_engine',
        'container_runtime',
        'host_kernel',
        'sandbox_image',
        'test_runner',
      ]);
      expect(rows.every((r) => r.executor === 'platform')).toBe(true);
      expect(rows.find((r) => r.kind === 'sandbox_image')?.version).toBe(IMAGE);
      expect(rows.find((r) => r.kind === 'test_runner')?.version).toBe('node_test@22-trixie-slim');
      const engine = spawnSync(
        'docker',
        ['info', '--format', '{{.ServerVersion}} {{.KernelVersion}}'],
        {
          encoding: 'utf8',
        },
      ).stdout.trim();
      expect(engine).toBe(
        `${rows.find((r) => r.kind === 'container_engine')?.version} ${rows.find((r) => r.kind === 'host_kernel')?.version}`,
      );
    }, 300_000);

    it('lists the company runs that executed a component, scoped to the tenant', async () => {
      const page = RuntimeExposure.parse(
        (await exposure(`kind=sandbox_image&version=${encodeURIComponent(IMAGE)}`).expect(200))
          .body,
      );
      expect(page.items.map((i) => i.runId)).toEqual([ids.run]);
      expect(page.items[0]).toMatchObject({ executors: ['platform'], executions: 1 });
      expect(page.retirement).toBeNull();
      expect(page.nextCursor).toBeNull();
      const none = RuntimeExposure.parse(
        (await exposure('kind=host_kernel&version=0.0.0-never').expect(200)).body,
      );
      expect(none.items).toEqual([]);
      await exposure('kind=firmware&version=1').expect(400);
      await exposure('kind=host_kernel').expect(400);
      await exposure(
        `kind=sandbox_image&version=${encodeURIComponent(IMAGE)}&cursor=forged`,
      ).expect(400);
      // Another organization sees neither the company nor its runs.
      await exposure(`kind=sandbox_image&version=${encodeURIComponent(IMAGE)}`, bob, bh).expect(
        404,
      );
      const other = await as('app_runtime', { 'app.tenant_id': bh['X-Tenant-Id']! }, (c) =>
        c.query('SELECT count(*)::int AS n FROM run_runtime_components'),
      );
      expect(other.rows[0].n).toBe(0);
    });

    it('refuses a test run on a retired component before any container starts', async () => {
      await operator([
        'retire-runtime',
        ...[
          '--kind',
          'sandbox_image',
          '--version',
          IMAGE,
          '--reason',
          'CVE-2026-0003 in the image',
        ],
      ]);
      const { run } = await startRun('Run the tests on a retired image');
      ids.retired = run;
      const events = await toolEvents(run);
      const failed = events.find((e) => e.type === 'TOOL_FAILED');
      expect(String(failed?.payload.error)).toMatch(
        /^runtime_retired: sandbox_image node:22-trixie-slim@sha256:[0-9a-f]{64} is retired \(CVE-2026-0003 in the image\); no container was started$/,
      );
      expect(events.some((e) => e.type === 'TOOL_SUCCEEDED')).toBe(false);
      // Nothing executed, so nothing was recorded for this run.
      expect(await components(run)).toEqual([]);
      const page = RuntimeExposure.parse(
        (await exposure(`kind=sandbox_image&version=${encodeURIComponent(IMAGE)}`).expect(200))
          .body,
      );
      expect(page.retirement?.reason).toBe('CVE-2026-0003 in the image');
      expect(page.items.map((i) => i.runId)).toEqual([ids.run]);
      await operator(['unretire-runtime', '--kind', 'sandbox_image', '--version', IMAGE]);
    }, 300_000);
    it('a worker records only its own run and nothing changes a recorded row', async () => {
      const [mine] = await q<{ company_id: string }>(
        'SELECT company_id FROM agent_runs WHERE id = $1',
        [ids.run],
      );
      const other = ids.retired!;
      const insert = (c: pg.Client, run: string) =>
        c.query(
          `INSERT INTO run_runtime_components (tenant_id, company_id, run_id, seq, executor, kind, version)
         VALUES ($1, $2, $3, 999, 'platform', 'browser', 'forged')`,
          [tenant, mine!.company_id, run],
        );
      // Bound to another run: refused by RLS.
      expect(
        await code(
          as(
            'aicos_worker',
            { 'app.tenant_id': tenant, 'app.run_id': other, 'app.spend_ledger': '1' },
            (c) => insert(c, ids.run!),
          ),
        ),
      ).toBe('42501');
      // Bound to its own run: allowed.
      expect(
        await code(
          as(
            'aicos_worker',
            { 'app.tenant_id': tenant, 'app.run_id': ids.run!, 'app.spend_ledger': '1' },
            (c) => insert(c, ids.run!),
          ),
        ),
      ).toBeUndefined();
      // Members read but never write.
      expect(
        await code(as('app_runtime', { 'app.tenant_id': tenant }, (c) => insert(c, ids.run!))),
      ).toBe('42501');
      expect(
        await code(
          q(`UPDATE run_runtime_components SET version = 'x' WHERE run_id = $1`, [ids.run]),
        ),
      ).toBeDefined();
    });
  },
);
