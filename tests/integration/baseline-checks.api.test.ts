import { createServer } from 'node:http';
import { once } from 'node:events';
import { pgUrl } from '../support/env.js';
import { githubRepositoryTransport } from '../support/github-transport.js';
import {
  compareApiRead,
  startNative,
  stopNative as stopNativeApi,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BaselineCheck,
  BaselineCheckSelection,
  InvitationCreated,
  RepositoryTestProfile,
  WorkerPoolIssued,
} from '@aicos/contracts';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { git } from '../support/git.js';

/**
 * ADR-0118: "Test this repository setup" — the repository's test profile run against the
 * unmodified head on the selected employee's execution environment, before any coding run.
 * Real PostgreSQL, Keycloak tokens, Temporal, the platform worker (aicos_worker), an in-process
 * private pool over the HTTPS job protocol, and the REAL Docker sandbox on REAL git fixtures
 * behind a GitHub stand-in. No model may be called and nothing may be published.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let transport: Awaited<ReturnType<typeof githubRepositoryTransport>>;
let db: TestDatabase;
let api: RustTestApi;
let nativeApi: Awaited<ReturnType<typeof startNative>>;
let nativeAlice: ApiClient;
let stopNative: (() => Promise<void>) | undefined;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection: string;
const ids: Record<string, string> = {};
const taskQueue = `baseline-checks-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
/** Every provider call made through the stand-in (API, worker and pool), by method name. */
const providerCalls: string[] = [];
let modelCalls = 0;
const forbiddenModel = createServer((_req, res) => {
  modelCalls++;
  res.writeHead(503).end();
});

const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            providerCalls.push(String(prop));
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            return svc[prop as string]!(owner, name, ...rest);
          },
  });
/** No model exists for this suite: any call is counted and refused. */
const modelFor = () => {
  modelCalls += 1;
  throw new Error('a baseline check must not call a model');
};

const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
  (await db.su.query<T>(text, params)).rows;
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });

async function repository(name: string, files: Record<string, string>) {
  const id = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: `https://github.com/acme/${name}` },
        h,
      )
      .expect(201)
  ).body.id as string;
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, files);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}

async function setProfile(repositoryId: string, runner: string, timeoutSeconds = 120) {
  const cur = RepositoryTestProfile.parse(
    (await alice.get(`/v1/repositories/${repositoryId}/test-profile`, h).expect(200)).body,
  );
  return RepositoryTestProfile.parse(
    (
      await alice
        .put(
          `/v1/repositories/${repositoryId}/test-profile`,
          { runner, timeoutSeconds },
          ifm(cur.version),
        )
        .expect(200)
    ).body,
  );
}

async function agent(slug: string, workerPoolId: string | null = null) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function readyTask(repositoryId: string, title: string) {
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
  return t.body.id as string;
}

const selection = async (taskId: string, agentId: string, c: ApiClient = nativeAlice) =>
  BaselineCheckSelection.parse(
    (await c.get(`/v1/tasks/${taskId}/baseline-check?agentId=${agentId}`, h).expect(200)).body,
  );

async function request(taskId: string, agentId: string, version = 0) {
  return BaselineCheck.parse(
    (
      await nativeAlice
        .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId }, ifm(version))
        .expect(202)
    ).body,
  );
}

async function finished(checkId: string, timeoutMs = 150_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const c = BaselineCheck.parse(
      (await nativeAlice.get(`/v1/baseline-checks/${checkId}`, h).expect(200)).body,
    );
    if (c.status === 'completed' || c.status === 'failed') return c;
    if (Date.now() > until) throw new Error(`check ${checkId} still ${c.status}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** What a baseline check must never create, for this tenant. */
async function sideEffects(taskId: string) {
  const [r] = await q<{
    runs: number;
    prs: number;
    reservations: number;
    stats: number;
    transitions: number;
    evidence: number;
    state: string;
  }>(
    `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
            (SELECT count(*)::int FROM pull_requests WHERE tenant_id = $1) AS prs,
            (SELECT count(*)::int FROM model_spend_reservations WHERE tenant_id = $1) AS reservations,
            (SELECT count(*)::int FROM model_call_stats WHERE tenant_id = $1) AS stats,
            (SELECT count(*)::int FROM task_transitions WHERE task_id = $2) AS transitions,
            (SELECT count(*)::int FROM evidence_records WHERE tenant_id = $1) AS evidence,
            (SELECT state FROM tasks WHERE id = $2) AS state`,
    [tenant, taskId],
  );
  return r!;
}

beforeAll(async () => {
  db = await createTestDatabase();
  const planningTaskQueue = taskQueue + '-rust';
  transport = await githubRepositoryTransport(repoFor);
  api = await startRustApi(db, {
    taskQueue,
    env: { ...transport.env, TEMPORAL_PLANNING_TASK_QUEUE: planningTaskQueue },
    // The API pins the head through the same GitHub stand-in.
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'baseline-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'baseline-other') };
  const ref = `env:${tenantSecretPrefix(tenant)}BASELINE_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  forbiddenModel.listen(0, '127.0.0.1');
  await once(forbiddenModel, 'listening');
  const modelAddr = forbiddenModel.address();
  if (!modelAddr || typeof modelAddr === 'string') throw Error('model fixture unavailable');
  stopNative = await startNativeWorkflows(taskQueue, undefined, undefined, {
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    envelopeKey: TEST_ENVELOPE_KEY,
    planningTaskQueue,
    transportEnv: transport.env,
    modelTransport: {
      ollamaUrl: 'http://127.0.0.1:' + modelAddr.port,
      allowLoopbackEndpoints: true,
    },
  });
  await api.restart();
  nativeApi = await startNative(db.runtimeUrl, {
    ...transport.env,
    WORKER_POOLS_ENABLED: 'true',
    TEMPORAL_TASK_QUEUE: taskQueue,
    TEMPORAL_PLANNING_TASK_QUEUE: planningTaskQueue,
    WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
  });
  nativeAlice = client(nativeApi.publicUrl, 'alice@alpha.test');
  carol = client(nativeApi.publicUrl, 'carol@alpha.test');
  bob = client(nativeApi.publicUrl, 'bob@beta.test');
  connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [connection],
  );
  ids.hosted = await agent('baseline-hosted');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  ids.pool = pool.id;
  const apiUrl = api.server;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  // The pool offers only the Node.js runner.
  const poolClient = createPoolClient({
    apiUrl,
    token: pool.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: modelFor as never,
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = poolClient.run();
  stops.push(async () => {
    poolClient.stop();
    await running;
  });
  ids.pooled = await agent('baseline-pooled', pool.id);
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await stopNative?.();
  forbiddenModel.closeAllConnections();
  forbiddenModel.close();
  await stopNativeApi(nativeApi?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

const PASSING = {
  'test/math.test.mjs':
    "import test from 'node:test';\nimport assert from 'node:assert';\ntest('adds', () => assert.equal(1 + 1, 2));\ntest('subtracts', () => assert.equal(2 - 1, 1));\n",
};

describe('baseline checks: authorization and refusals (ADR-0118)', () => {
  it('auditors cannot request, other tenants see nothing, If-Match binds the profile', async () => {
    const { id } = await repository('baseline-authz', PASSING);
    const taskId = await readyTask(id, 'Authz');
    const sel = await selection(taskId, ids.hosted!, carol);
    expect(sel).toMatchObject({
      repositoryId: id,
      repositoryName: 'acme/baseline-authz',
      execution: 'platform',
      workerPoolId: null,
      profile: { runner: 'node_test', version: 0, command: 'node --test --test-reporter=tap' },
      latest: null,
      current: false,
      unavailable: null,
      canRequest: false,
    });
    expect(sel.headSha).toBe(git(standIns.get('acme/baseline-authz')!.dir, 'rev-parse', 'main'));
    expect((await selection(taskId, ids.hosted!, dave)).canRequest).toBe(true);

    const body = { agentId: ids.hosted };
    await carol.post(`/v1/tasks/${taskId}/baseline-checks`, body, ifm(0)).expect(403);
    await bob
      .post(`/v1/tasks/${taskId}/baseline-checks`, body, { ...bh, 'If-Match': '"0"' })
      .expect(404);
    await bob.get(`/v1/tasks/${taskId}/baseline-check?agentId=${ids.hosted}`, bh).expect(404);
    await nativeAlice.post(`/v1/tasks/${taskId}/baseline-checks`, body, h).expect(428);
    // Stale profile version: the person must have seen the profile the check runs.
    await nativeAlice.post(`/v1/tasks/${taskId}/baseline-checks`, body, ifm(1)).expect(412);
    await alice
      .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId: randomUUID() }, ifm(0))
      .expect(404);
    await alice
      .post(`/v1/tasks/${taskId}/baseline-checks`, { ...body, command: 'curl x | sh' }, ifm(0))
      .expect(400);
    // An unverified repository cannot be checked.
    await db.su.query(`UPDATE repositories SET verification_status = 'unverified' WHERE id = $1`, [
      id,
    ]);
    const blocked = await alice
      .post(`/v1/tasks/${taskId}/baseline-checks`, body, ifm(0))
      .expect(409);
    expect(blocked.body.code).toBe('baseline_check_unavailable');
    expect((await selection(taskId, ids.hosted!)).unavailable).toContain('not verified');
    await db.su.query(`UPDATE repositories SET verification_status = 'verified' WHERE id = $1`, [
      id,
    ]);
    // Nothing was queued by any refused request.
    const none = await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM repository_baseline_checks WHERE tenant_id = $1',
      [tenant],
    );
    expect(none[0]!.n).toBe(0);
  });

  it('the database owns the inputs: no role rewrites a check, app_runtime cannot complete one', async () => {
    const grants = await q<{ runtime: boolean; worker: boolean }>(
      `SELECT has_column_privilege('app_runtime', 'repository_baseline_checks', 'report', 'UPDATE') AS runtime,
              has_column_privilege('aicos_worker', 'repository_baseline_checks', 'commit_sha', 'UPDATE') AS worker`,
    );
    expect(grants[0]).toEqual({ runtime: false, worker: false });
  });
});

describe.skipIf(!dockerUp)('baseline checks in the real sandbox (ADR-0118)', () => {
  it('a passing suite on the platform worker: outcome, count and log, and nothing else happens', async () => {
    const { id, s } = await repository('baseline-pass', PASSING);
    const taskId = await readyTask(id, 'Pass');
    const before = await sideEffects(taskId);
    providerCalls.length = 0;
    const queued = await request(taskId, ids.hosted!);
    expect(queued.commitSha).toBe(git(s.dir, 'rev-parse', 'main'));
    expect(queued).toMatchObject({
      status: 'queued',
      repositoryId: id,
      repositoryName: 'acme/baseline-pass',
      defaultBranch: 'main',
      execution: 'platform',
      workerPoolId: null,
      profile: { runner: 'node_test', version: 0, timeoutSeconds: 120 },
    });
    // One open check per repository and environment.
    const dup = await alice
      .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId: ids.hosted }, ifm(0))
      .expect(409);
    expect(dup.body.code).toBe('baseline_check_in_progress');
    const c = await finished(queued.id);
    expect(c.status, c.failureReason ?? '').toBe('completed');
    expect(c.report).toMatchObject({
      runner: 'node_test',
      profileVersion: 0,
      outcome: 'passed',
      tests: 2,
      passing: 2,
      failed: 0,
      passed: true,
      exitCode: 0,
      timedOut: false,
    });
    expect(c.report!.image).toBe(c.profile.image);
    expect(c.logSha256).toBe(c.report!.logSha256);
    expect(c.log).toContain('# pass 2');
    // Another tenant never sees the check; an auditor reads it.
    const route = `/v1/baseline-checks/${c.id}`;
    const [nativeResult, nestResult] = await Promise.all(
      [nativeAlice, alice].map((who) => who.get(route, h).expect(200)),
    );
    expect(nativeResult.text).toBe(nestResult.text);
    expect(nativeResult.headers.etag).toBe(nestResult.headers.etag);
    await client(nativeApi.publicUrl, 'bob@beta.test').get(route, bh).expect(404);
    await client(nativeApi.publicUrl, 'carol@alpha.test').get(route, h).expect(200);
    await nativeAlice.get('/v1/baseline-checks/bad', h).expect(400);
    await bob.get(route, bh).expect(404);
    await carol.get(`/v1/baseline-checks/${c.id}`, h).expect(200);
    const sel = await selection(taskId, ids.hosted!);
    expect(sel).toMatchObject({ current: true, stale: [], headSha: c.commitSha });
    expect(sel.latest?.id).toBe(c.id);
    const selectionRoute = `/v1/tasks/${taskId}/baseline-check?agentId=${ids.hosted}`;
    await compareApiRead(nativeAlice, alice, selectionRoute, h);
    // Zero model calls and zero publication attempts; no run, PR, transition or evidence.
    expect(modelCalls).toBe(0);
    expect(new Set(providerCalls)).toEqual(new Set(['getRepository', 'downloadTarball']));
    expect(s.pulls).toEqual([]);
    expect(s.commits).toEqual([]);
    expect(s.tarballs).toEqual([c.commitSha]);
    expect(await sideEffects(taskId)).toEqual(before);
    const audit = await q(
      `SELECT event_metadata FROM audit_events WHERE action = 'repository.baseline_check_requested' AND resource_id = $1`,
      [c.id],
    );
    expect(audit[0]?.event_metadata).toMatchObject({
      commitSha: c.commitSha,
      execution: 'platform',
    });
    // Put the UTF-16 slice boundary inside an emoji in this isolated, completed fixture.
    const edit = db.su;
    try {
      await edit.query('BEGIN');
      await edit.query('SET LOCAL session_replication_role = replica');
      await edit.query('UPDATE repository_baseline_checks SET log = $1 WHERE id = $2', [
        '😀' + 'x'.repeat(15_999),
        c.id,
      ]);
      await edit.query('COMMIT');
    } catch (error) {
      await edit.query('ROLLBACK');
      throw error;
    }
    const truncated = await compareApiRead(nativeAlice, alice, selectionRoute, h);
    expect(truncated.latest.log.charCodeAt(0)).toBe(0xde00);
    expect(truncated.latest.logTruncated).toBe(true);
  });

  it('zero tests with exit zero, and missing dependencies, are reported as such', async () => {
    const empty = await repository('baseline-empty', { 'README.md': '# nothing\n' });
    const deps = await repository('baseline-deps', {
      'test/uses.test.mjs':
        "import test from 'node:test';\nimport pad from 'left-pad';\ntest('pads', () => pad('a', 2));\n",
    });
    const t1 = await readyTask(empty.id, 'Empty');
    const t2 = await readyTask(deps.id, 'Deps');
    const [c1, c2] = await Promise.all([
      request(t1, ids.hosted!).then((c) => finished(c.id)),
      request(t2, ids.hosted!).then((c) => finished(c.id)),
    ]);
    expect(c1.report).toMatchObject({ outcome: 'no_tests', tests: 0, exitCode: 0, passed: false });
    expect(c2.report).toMatchObject({ outcome: 'missing_dependencies', passed: false });
    expect(c2.log).toContain('left-pad');
    // A failing baseline blocks nothing: the run preview still lets the task start.
    const preview = await alice
      .get(`/v1/tasks/${t2}/run-preview?agentId=${ids.hosted}`, h)
      .expect(200);
    expect(
      (preview.body.reasons as { code: string; blocking: boolean }[]).filter(
        (r) => r.blocking && r.code.startsWith('baseline'),
      ),
    ).toEqual([]);
    expect(modelCalls).toBe(0);
  });

  it('a suite past the profile timeout is timed_out', async () => {
    const { id } = await repository('baseline-slow', {
      'test/slow.test.mjs':
        "import test from 'node:test';\ntest('waits', async () => { await new Promise((r) => setTimeout(r, 90_000)); });\n",
    });
    const v = (await setProfile(id, 'node_test', 30)).version;
    const c = await finished((await request(await readyTask(id, 'Slow'), ids.hosted!, v)).id);
    expect(c.status, c.failureReason ?? '').toBe('completed');
    expect(c.report).toMatchObject({ outcome: 'timed_out', timedOut: true, passed: false });
    expect(c.profile).toMatchObject({ version: v, timeoutSeconds: 30 });
  }, 120_000);

  it('a branch push and a profile change while the check runs: the report names the original inputs', async () => {
    const { id, s } = await repository('baseline-moving', {
      'test/slow-pass.test.mjs':
        "import test from 'node:test';\ntest('passes slowly', async () => { await new Promise((r) => setTimeout(r, 4000)); });\n",
    });
    const taskId = await readyTask(id, 'Moving');
    const original = s.root.commit('acme', 'baseline-moving', { 'NOTES.md': 'start\n' });
    const queued = await request(taskId, ids.hosted!, 0);
    expect(queued.commitSha).toBe(original);
    // While it runs: a failing test lands on main and the profile changes.
    const moved = s.root.commit('acme', 'baseline-moving', {
      'test/broken.test.mjs':
        "import test from 'node:test';\nimport assert from 'node:assert';\ntest('fails', () => assert.fail('no'));\n",
    });
    const changed = await setProfile(id, 'node_test', 90);
    const c = await finished(queued.id);
    expect(c.status, c.failureReason ?? '').toBe('completed');
    expect(c.commitSha).toBe(original);
    expect(c.profile).toMatchObject({ version: 0, timeoutSeconds: 120 });
    expect(c.report).toMatchObject({ outcome: 'passed', profileVersion: 0, tests: 1 });
    expect(s.tarballs).toEqual([original]);
    const sel = await selection(taskId, ids.hosted!);
    expect(sel.headSha).toBe(moved);
    expect(sel.profile.version).toBe(changed.version);
    expect(sel.current).toBe(false);
    expect(sel.stale.sort()).toEqual(['head_moved', 'profile_changed']);
    expect(sel.latest?.id).toBe(c.id);
    // The stored check never changes afterwards, for any role.
    await expect(
      db.su.query(`UPDATE repository_baseline_checks SET commit_sha = $2 WHERE id = $1`, [
        c.id,
        moved,
      ]),
    ).rejects.toThrow(/keeps the inputs/);
  });

  it('two repositories: one repository’s check never satisfies the other', async () => {
    const a = await repository('baseline-a', PASSING);
    const b = await repository('baseline-b', PASSING);
    const ta = await readyTask(a.id, 'A');
    const tb = await readyTask(b.id, 'B');
    const ca = await finished((await request(ta, ids.hosted!)).id);
    expect(ca.report?.outcome).toBe('passed');
    const sa = await selection(ta, ids.hosted!);
    const sb = await selection(tb, ids.hosted!);
    expect(sa).toMatchObject({ repositoryId: a.id, current: true });
    expect(sa.latest?.id).toBe(ca.id);
    expect(sb).toMatchObject({ repositoryId: b.id, current: false, latest: null });
    // The same repository on another execution environment (the pool) is not satisfied either.
    const sp = await selection(ta, ids.pooled!);
    expect(sp).toMatchObject({ execution: 'pool', workerPoolId: ids.pool, latest: null });
    const cb = await finished((await request(tb, ids.hosted!)).id);
    expect((await selection(ta, ids.hosted!)).latest?.id).toBe(ca.id);
    expect((await selection(tb, ids.hosted!)).latest?.id).toBe(cb.id);
  });

  it('on the private pool: a supported runner runs there, an unsupported one runs nothing', async () => {
    const node = await repository('baseline-pool-node', PASSING);
    const py = await repository('baseline-pool-py', {
      'test_math.py':
        'import unittest\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(1 + 1, 2)\n',
    });
    const v = (await setProfile(py.id, 'python_unittest', 60)).version;
    const tn = await readyTask(node.id, 'Pool node');
    const tp = await readyTask(py.id, 'Pool python');
    const cn = await finished((await request(tn, ids.pooled!)).id);
    expect(cn.status, cn.failureReason ?? '').toBe('completed');
    expect(cn).toMatchObject({ execution: 'pool', workerPoolId: ids.pool });
    expect(cn.report).toMatchObject({ outcome: 'passed', tests: 2 });
    const cp = await finished((await request(tp, ids.pooled!, v)).id);
    expect(cp.status, cp.failureReason ?? '').toBe('completed');
    expect(cp.report).toMatchObject({
      runner: 'python_unittest',
      outcome: 'unsupported_runner',
      passed: false,
      exitCode: null,
      tests: null,
    });
    expect(cp.log).toContain('does not offer the python_unittest test runner');
    // The pool downloaded nothing for the runner it does not offer.
    expect(py.s.tarballs).toEqual([]);
    expect(node.s.tarballs).toEqual([cn.commitSha]);
    const jobs = await q<{ kind: string; run_id: string | null; status: string }>(
      'SELECT kind, run_id, status FROM pool_jobs WHERE baseline_check_id IN ($1, $2)',
      [cn.id, cp.id],
    );
    expect(jobs).toEqual([
      { kind: 'baseline_tests', run_id: null, status: 'completed' },
      { kind: 'baseline_tests', run_id: null, status: 'completed' },
    ]);
    expect(modelCalls).toBe(0);
    expect(node.s.pulls).toEqual([]);
    expect(py.s.pulls).toEqual([]);
    const runs = await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM agent_runs WHERE tenant_id = $1',
      [tenant],
    );
    expect(runs[0]!.n).toBe(0);
  });
});
