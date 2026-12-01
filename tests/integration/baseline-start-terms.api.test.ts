import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { githubRepositoryTransport } from '../support/github-transport.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  BaselineCheck,
  ExecutionPolicy,
  InvitationCreated,
  RepositoryTestProfile,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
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
import { BASELINE_START_FIELDS, baselineStartBody } from '../../apps/web/src/app/run-terms.js';

/**
 * ADR-0180: "Start from this tested baseline" with the start terms beside the tested commit. The
 * setup form's own fields and body (run-terms) drive the real start: real PostgreSQL, Keycloak
 * tokens, Temporal, the REAL Docker sandbox on REAL git fixtures behind a GitHub stand-in, and
 * an in-process private pool on an older release over the HTTPS job protocol.
 *
 * - A passing baseline, then an edit that fails its final tests: the run keeps the tested SHA,
 *   gets its one repair, and publishes nothing when gated. A double submission is one run.
 * - The terms never bypass the baseline checks: a moved head and a changed profile start
 *   nothing; a private worker that cannot withhold a publication never gets the work.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const emp = (k: string) => {
  const v = ids[k];
  if (!v) throw new Error(`setup: no ${k}`);
  return v;
};
const taskQueue = `baseline-terms-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let script: (step: number) => Step = () => ({ content: 'nothing' });
const modelCalls = { n: 0 };
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    return script(messages.filter((m) => m.role === 'assistant').length);
  });

type Hook = (args: unknown[], real: (...a: unknown[]) => Promise<unknown>) => Promise<unknown>;
let hooks: Record<string, Hook> = {};
const repoFor = (token: string): RepositoryService =>
  new Proxy({} as RepositoryService, {
    get: (_t, prop) =>
      prop === 'provider'
        ? 'github'
        : (owner: string, name: string, ...rest: unknown[]) => {
            const s = standIns.get(`${owner}/${name}`);
            if (!s) throw new Error(`no fixture repository ${owner}/${name}`);
            const svc = s.service(token) as unknown as Record<string, (...a: unknown[]) => unknown>;
            const real = async (...a: unknown[]) =>
              (svc[prop as string] as (...x: unknown[]) => unknown)(owner, name, ...a);
            const hook = hooks[prop as string];
            return hook ? hook(rest, real) : real(...rest);
          },
  });

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const PASSING = {
  'src/add.mjs': 'export const add = (a, b) => a + b;\n',
  'test/add.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { add } from '../src/add.mjs';",
    "test('adds', () => assert.equal(add(2, 3), 5));",
    '',
  ].join('\n'),
};
/** A private worker release before the publish gate (ADR-0169: 1.2.0). */
const OLDER = 'aicos-private-worker/1.1.0';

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
  await q(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [id, connection],
  );
  const s = repoStandIn('acme', name, files);
  standIns.set(`acme/${name}`, s);
  return { id, s };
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
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

/** A real baseline check of the selection, to its end. */
async function check(taskId: string, agentId: string, profileVersion = 0) {
  const queued = BaselineCheck.parse(
    (
      await alice
        .post(`/v1/tasks/${taskId}/baseline-checks`, { agentId }, ifm(profileVersion))
        .expect(202)
    ).body,
  );
  const until = Date.now() + 150_000;
  for (;;) {
    const c = BaselineCheck.parse(
      (await alice.get(`/v1/baseline-checks/${queued.id}`, h).expect(200)).body,
    );
    if (c.status === 'completed' || c.status === 'failed') return c;
    if (Date.now() > until) throw new Error(`check ${c.id} still ${c.status}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** What a refused start must never leave behind, for the task and the tenant. */
async function nothingStarted(taskId: string) {
  const [r] = await q<{ runs: number; reservations: number; dispatches: number; state: string }>(
    `SELECT (SELECT count(*)::int FROM agent_runs WHERE task_id = $1) AS runs,
            (SELECT count(*)::int FROM model_spend_reservations r
               JOIN agent_runs a ON a.id = r.run_id WHERE a.task_id = $1) AS reservations,
            (SELECT count(*)::int FROM run_dispatches WHERE task_id = $1) AS dispatches,
            (SELECT state FROM tasks WHERE id = $1) AS state`,
    [taskId],
  );
  expect(r).toEqual({ runs: 0, reservations: 0, dispatches: 0, state: 'ready' });
}

/**
 * The setup form's submission: its checkboxes as ticked (each submits "true", as the form's
 * checkbox fields do), the body startFromTestedBaselineAction builds from them, and the form's
 * idempotency key.
 */
function submitForm(
  taskId: string,
  agentId: string,
  check: { id: string; repositoryId: string },
  ticked: string[],
  key: string = randomUUID(),
) {
  const fd = new FormData();
  for (const f of BASELINE_START_FIELDS)
    if (f.kind === 'checkbox' && ticked.includes(f.name)) fd.set(f.name, 'true');
  const body = baselineStartBody(fd, {
    agentId,
    repositoryId: check.repositoryId,
    checkId: check.id,
  });
  return alice.post(`/v1/tasks/${taskId}/runs`, body, { ...h, 'Idempotency-Key': key });
}
const BOTH = ['testRepair', 'publishOnlyIfGreen'];
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );

const finished = (runId: string) =>
  waitForRun(alice, tenant, runId, (r) => r.state !== 'queued' && r.state !== 'running', 180_000);
const prepared = async (runId: string) =>
  (
    await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'WORKSPACE_PREPARED'`,
      [runId],
    )
  )[0]?.payload;

let transport: Awaited<ReturnType<typeof githubRepositoryTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  // The API reads the provider head through the same GitHub stand-in.
  transport = await githubRepositoryTransport(repoFor);
  api = await startRustApi(db, { taskQueue, env: transport.env });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'baseline-terms');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['workspace_read', 'workspace_write', 'workspace_list', 'run_tests'],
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
  const ref = `env:${tenantSecretPrefix(tenant)}BASELINE_TERMS_GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-repo-token';
  await api.restart();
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
  ids.hosted = await agent('terms-hosted');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: OLDER })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl: api.server,
    token: pool.token ?? '',
    version: OLDER,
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
  ids.pooled = await agent('terms-older-pool', pool.id);
  // Another organization, with a task and an employee of its own.
  const other = await createTenant(bob, 'baseline-terms-other');
  bh = { 'X-Tenant-Id': other };
  const op = await seedPortfolio(bob, other);
  ids.otherAgent = (
    await bob
      .post(
        `/v1/companies/${op.company}/agents`,
        {
          slug: 'other',
          name: 'other',
          roleTitle: 'Engineer',
          instructions: 'x',
          allowedTools: [],
          modelRoutes: ['test:scripted'],
        },
        bh,
      )
      .expect(201)
  ).body.id as string;
  const ot = await bob
    .post(`/v1/projects/${op.commerceProject}/tasks`, { title: 'Theirs', description: 'x' }, bh)
    .expect(201);
  await bob
    .post(
      `/v1/tasks/${ot.body.id}/transitions`,
      { to: 'ready', reason: 'go' },
      {
        ...bh,
        'If-Match': '"1"',
      },
    )
    .expect(200);
  ids.otherTask = ot.body.id as string;
}, 240_000);

afterAll(async () => {
  await transport?.close();
  hooks = {};
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe.skipIf(!dockerUp)('start terms beside a tested baseline (ADR-0180)', () => {
  it('a passing baseline, then an edit that fails its final tests: tested SHA kept, one repair, nothing published; a double submission is one run', async () => {
    const { id, s } = await repository('terms-gated', PASSING);
    const taskId = await codingTask(id, 'Gated from baseline');
    const passed = await check(taskId, emp('hosted'));
    expect(passed.report).toMatchObject({ outcome: 'passed', passed: true });
    const tested = git(s.dir, 'rev-parse', 'main');
    expect(passed.commitSha).toBe(tested);
    const broken = 'export const add = (a, b) => a * b;\n';
    const still = 'export const add = (a, b) => a - b;\n';
    // The edit breaks the suite; the repair attempt does not fix it.
    script = (step) =>
      step === 0
        ? {
            toolCalls: [
              call('workspace_write', {
                path: 'src/add.mjs',
                content: broken,
                revision: fileRevision(PASSING['src/add.mjs']),
              }),
            ],
          }
        : step === 2
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: still,
                  revision: fileRevision(broken),
                }),
              ],
            }
          : { content: step === 1 ? 'Changed add.' : 'Tried a repair.' };
    modelCalls.n = 0;
    const key = randomUUID();
    const [one, two] = await Promise.all([
      submitForm(taskId, emp('hosted'), passed, BOTH, key),
      submitForm(taskId, emp('hosted'), passed, BOTH, key),
    ]);
    expect([one.status, two.status]).toEqual([202, 202]);
    const run = AgentRun.parse(one.body);
    expect(AgentRun.parse(two.body).id).toBe(run.id);
    expect(run).toMatchObject({
      baselineCheckId: passed.id,
      baselineSha: tested,
      testRepair: true,
      publishOnlyIfGreen: true,
    });
    // The same key with other terms is not another start.
    const other = await submitForm(taskId, emp('hosted'), passed, [], key);
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect(await q('SELECT id FROM agent_runs WHERE task_id = $1', [taskId])).toEqual([
      { id: run.id },
    ]);
    const queued = (await eventsOf(run.id)).find((e) => e.type === 'RUN_QUEUED');
    expect(queued?.payload).toMatchObject({
      baselineCheckId: passed.id,
      baselineSha: tested,
      testRepair: true,
      publishOnlyIfGreen: true,
    });

    const done = AgentRun.parse(await finished(run.id));
    expect(done.state, done.failureReason ?? '').toBe('failed');
    expect(done.failureReason).toMatch(/^publication_withheld: /);
    expect(await prepared(run.id)).toMatchObject({
      baseSha: tested,
      testedBaseline: { checkId: passed.id, sha: tested },
    });
    const ev = await eventsOf(run.id);
    const reports = ev
      .filter(
        (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
      )
      .map((e) => (e.payload.report as { outcome: string }).outcome);
    expect(reports).toEqual(['failed', 'failed']);
    expect(ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'PUBLICATION_WITHHELD')).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'PR_OPENED')).toHaveLength(0);
    expect(await q('SELECT 1 FROM pull_requests WHERE run_id = $1', [run.id])).toEqual([]);
    expect(s.pulls).toHaveLength(0);
    expect(s.commits).toHaveLength(0);
    expect(git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/')).toBe(
      'refs/heads/main',
    );
    expect(modelCalls.n).toBe(4);
  }, 400_000);

  it('the terms never bypass the baseline checks: a moved head and a changed profile start nothing', async () => {
    const { id, s } = await repository('terms-refusals', PASSING);
    const taskId = await codingTask(id, 'Refused with terms');
    const passed = await check(taskId, emp('hosted'));
    expect(passed.report).toMatchObject({ outcome: 'passed', passed: true });
    const before = modelCalls.n;
    // Auditors and another organization cannot use the form either.
    await carol
      .post(
        `/v1/tasks/${taskId}/runs`,
        { agentId: ids.hosted, baselineCheckId: passed.id, publishOnlyIfGreen: true },
        h,
      )
      .expect(403);
    await bob
      .post(
        `/v1/tasks/${ids.otherTask}/runs`,
        { agentId: ids.otherAgent, baselineCheckId: passed.id, publishOnlyIfGreen: true },
        bh,
      )
      .expect(404);

    const moved = s.root.commit('acme', 'terms-refusals', { 'NOTES.md': 'moved\n' });
    const stale = await submitForm(taskId, emp('hosted'), passed, BOTH);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('baseline_start_stale');
    expect(stale.body.detail).toContain(`to ${moved.slice(0, 12)}`);

    const again = await check(taskId, emp('hosted'));
    expect(again.commitSha).toBe(moved);
    const cur = RepositoryTestProfile.parse(
      (await alice.get(`/v1/repositories/${id}/test-profile`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/repositories/${id}/test-profile`,
        { runner: 'node_test', timeoutSeconds: 90 },
        ifm(cur.version),
      )
      .expect(200);
    const profile = await submitForm(taskId, emp('hosted'), again, BOTH);
    expect(profile.status).toBe(409);
    expect(profile.body.code).toBe('baseline_start_stale');
    expect(profile.body.detail).toMatch(/test profile changed/);
    await nothingStarted(taskId);
    expect(modelCalls.n).toBe(before);
  }, 400_000);

  it('a private worker that cannot withhold a publication never gets the gated work; the repair choice alone runs there', async () => {
    const { id, s } = await repository('terms-older-pool', PASSING);
    const taskId = await codingTask(id, 'Older pool from baseline');
    const passed = await check(taskId, emp('pooled'));
    expect(passed.report).toMatchObject({ outcome: 'passed', passed: true });
    script = () => ({ content: 'should never be asked' });
    modelCalls.n = 0;
    const started = await submitForm(taskId, emp('pooled'), passed, BOTH);
    expect(started.status).toBe(202);
    const run = AgentRun.parse(started.body);
    expect(run).toMatchObject({ baselineSha: passed.commitSha, publishOnlyIfGreen: true });
    const done = AgentRun.parse(await finished(run.id));
    expect(done.state).toBe('failed');
    expect(done.failureReason).toMatch(
      /publish_gate_unavailable: .*aicos-private-worker\/1\.2\.0 or later.*nothing was started/,
    );
    expect(modelCalls.n).toBe(0);
    expect(await q('SELECT 1 FROM pool_jobs WHERE run_id = $1', [run.id])).toEqual([]);
    expect(await prepared(run.id)).toBeUndefined();
    expect(s.pulls).toHaveLength(0);
    expect(s.commits).toHaveLength(0);
    // Without the gate, the same tested baseline starts on that worker with the repair choice.
    await alice
      .post(
        `/v1/tasks/${taskId}/transitions`,
        { to: 'ready', reason: 'again' },
        ifm(
          (
            (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
              task: { version: number };
            }
          ).task.version,
        ),
      )
      .expect(200);
    script = () => ({ content: 'Nothing to change.' });
    const plain = await submitForm(taskId, emp('pooled'), passed, ['testRepair']);
    expect(plain.status).toBe(202);
    const second = AgentRun.parse(plain.body);
    expect(second).toMatchObject({
      baselineSha: passed.commitSha,
      testRepair: true,
      publishOnlyIfGreen: false,
    });
    const end = AgentRun.parse(await finished(second.id));
    expect(end.failureReason ?? '').not.toMatch(/publish_gate_unavailable/);
    expect(await prepared(second.id)).toMatchObject({
      baseSha: passed.commitSha,
      workerPool: true,
    });
  }, 400_000);
});
