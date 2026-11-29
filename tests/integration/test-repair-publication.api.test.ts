import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RepositoryTestProfile,
  TaskEvidence,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { ProviderError, tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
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
 * ADR-0122, on both execution paths (the platform worker and an in-process private pool over the
 * HTTPS job protocol), with real PostgreSQL, Keycloak tokens, Temporal and the REAL Docker
 * sandbox on REAL git fixtures (the GitHub API is a stand-in over the repository):
 *
 * 1. A retried publication recovers exactly what an earlier attempt created when it holds the
 *    tested tree (lost acknowledgement after the branch and after the pull request); otherwise a
 *    conflict is recorded with what was observed, nothing is overwritten, no second pull request
 *    is opened and no evidence claims the other revision passed.
 * 2. A run started with the final-test repair option gets its first repairable failing report
 *    back once: a fix publishes a ready pull request with both reports; a second failure, an
 *    unchanged tree, exhausted allowance, cancellation and unsupported infrastructure never loop.
 * 3. Histories recorded before the change replay unchanged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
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
const taskQueue = `test-repair-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse> & { delayMs?: number };
let script: (step: number, messages: { role: string; content: string }[]) => Step = () => ({
  content: 'nothing',
});
const modelCalls = { n: 0 };
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    modelCalls.n += 1;
    return script(
      messages.filter((m) => m.role === 'assistant').length,
      messages as { role: string; content: string }[],
    );
  });

/** Per-method interception of the GitHub stand-in (lost acknowledgements, concurrent pushes). */
type Hook = (
  args: unknown[],
  real: (...a: unknown[]) => Promise<unknown>,
  s: RepoStandIn,
) => Promise<unknown>;
let hooks: Record<string, Hook> = {};
const once = (fn: Hook): Hook => {
  let done = false;
  return (args, real, s) => {
    if (done) return real(...args);
    done = true;
    return fn(args, real, s);
  };
};
/** The provider performs the request, but its answer never arrives. */
const loseAck = () =>
  once(async (args, real) => {
    await real(...args);
    throw new ProviderError('GitHub unreachable (TypeError)', 0, true);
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
            const real = async (...a: unknown[]) => svc[prop as string]!(owner, name, ...a);
            const hook = hooks[prop as string];
            return hook ? hook(rest, real, s) : real(...rest);
          },
  });

/** Moves `branch` to a new commit with `files` on `parent` (default: main), as a push would. */
async function plant(
  s: RepoStandIn,
  branch: string,
  files: { path: string; content: string }[],
  parent = git(s.dir, 'rev-parse', 'refs/heads/main'),
) {
  const scratch = `scratch/${randomUUID()}`;
  const { sha } = await s
    .service('fixture')
    .commitToNewBranch(s.owner, s.name, scratch, parent, 'pushed by someone else', files);
  git(s.dir, 'update-ref', `refs/heads/${branch}`, sha);
  git(s.dir, 'update-ref', '-d', `refs/heads/${scratch}`);
  s.commits.splice(
    s.commits.findIndex((c) => c.branch === scratch),
    1,
  );
  return sha;
}

const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  "test('zero', () => assert.equal(add(0, 0), 0));",
  '',
].join('\n');
const BROKEN = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'test/add.test.mjs': ADD_TEST,
};
const FIXED = 'export const add = (a, b) => a + b;\n';
const BROKEN_REV = fileRevision(BROKEN['src/add.mjs']);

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

async function setProfile(repositoryId: string, runner: string) {
  const cur = RepositoryTestProfile.parse(
    (await alice.get(`/v1/repositories/${repositoryId}/test-profile`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/repositories/${repositoryId}/test-profile`,
      { runner, timeoutSeconds: 120 },
      ifm(cur.version),
    )
    .expect(200);
}

async function agent(slug: string, workerPoolId: string | null = null, tools?: string[]) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Change the repository as asked.',
          allowedTools: tools ?? [
            'workspace_read',
            'workspace_write',
            'workspace_list',
            'run_tests',
          ],
          modelRoutes: ['test:scripted'],
          workerPoolId,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function codingTask(repositoryId: string | null, title: string) {
  const t = await alice
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      {
        title,
        description: 'Change it.',
        acceptanceCriteria: ['Tests pass'],
        ...(repositoryId ? { repositoryId } : {}),
      },
      h,
    )
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

let currentRun = '';
async function run(taskId: string, agentId: string, testRepair = false, timeoutMs = 180_000) {
  modelCalls.n = 0;
  const started = AgentRun.parse(
    (
      await alice
        .post(`/v1/tasks/${taskId}/runs`, { agentId, ...(testRepair ? { testRepair } : {}) }, h)
        .expect(202)
    ).body,
  );
  currentRun = started.id;
  expect(started.testRepair).toBe(testRepair);
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      timeoutMs,
    ),
  );
}

/** The pre-publication reports, the repair request, the publication and conflict of a run. */
async function outcome(runId: string) {
  const ev = await eventsOf(runId);
  return {
    ev,
    reports: ev
      .filter(
        (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
      )
      .map((e) => e.payload as Record<string, unknown> & { report: Record<string, unknown> }),
    repairs: ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED').map((e) => e.payload),
    opened: ev.filter((e) => e.type === 'PR_OPENED').map((e) => e.payload),
    conflicts: ev.filter((e) => e.type === 'PUBLICATION_CONFLICT').map((e) => e.payload),
    prs: await q<{ id: string; number: number; head_sha: string; head_branch: string }>(
      'SELECT id, number, head_sha, head_branch FROM pull_requests WHERE run_id = $1',
      [runId],
    ),
  };
}

/** Zero evidence of any kind for the run's task: nothing claims a publication or a passing test. */
async function noEvidence(taskId: string) {
  const ev = TaskEvidence.parse(
    (await alice.get(`/v1/tasks/${taskId}/evidence`, h).expect(200)).body,
  ).evidence;
  expect(ev.filter((e) => ['pull_request', 'provider_test'].includes(e.evidenceType))).toEqual([]);
}

/** One write unrelated to the failure, then a final answer: the first report fails. */
const repairing =
  (
    repair: (messages: { role: string; content: string }[]) => Step,
    after: Step = { content: 'Fixed add.' },
  ) =>
  (step: number, messages: { role: string; content: string }[]): Step => {
    if (step === 0)
      return { toolCalls: [call('workspace_write', { path: 'NOTES.md', content: 'notes\n' })] };
    if (step === 1) return { content: 'Done.' };
    if (step === 2) return repair(messages);
    return after;
  };
let repairPrompt = '';
const fixWith = (content: string) => (messages: { role: string; content: string }[]) => {
  repairPrompt = messages.at(-1)!.content;
  // ADR-0159: a whole-file replacement names the revision it replaces.
  return {
    toolCalls: [call('workspace_write', { path: 'src/add.mjs', content, revision: BROKEN_REV })],
  };
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'repair-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'repair-other') };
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
  const ref = `env:${tenantSecretPrefix(tenant)}REPAIR_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-engineer');
  const pool = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name: 'Pool' }, h).expect(201))
      .body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${pool.token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: pool.token!,
    version: 'test-pool/1',
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => modelFor(),
      log: pino({ level: 'silent' }),
      repoFor,
      // Node.js only: a Python profile is unsupported infrastructure on this pool.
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
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('the repair choice is pinned at authorization (ADR-0122)', () => {
  it('pinned on the run and in RUN_QUEUED; never changed later; refused without a repository or workspace tools; other tenant 404, auditor 403', async () => {
    const { id } = await repository('pin', BROKEN);
    const taskId = await codingTask(id, 'Pinned');
    // Auditors cannot start runs; another organization cannot see the task.
    await carol
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, testRepair: true }, h)
      .expect(403);
    await bob
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, testRepair: true }, bh)
      .expect(404);
    // Unknown fields and wrong types are refused (strict contract).
    await alice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, testRepair: 'yes' }, h)
      .expect(400);
    // A run that publishes nothing cannot ask for it.
    const noRepo = await codingTask(null, 'No repository');
    const r1 = await alice
      .post(`/v1/tasks/${noRepo}/runs`, { agentId: ids.hosted, testRepair: true }, h)
      .expect(409);
    expect(r1.body.code).toBe('test_repair_unavailable');
    const reader = await agent('reader', null, ['task_details']);
    const r2 = await alice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: reader, testRepair: true }, h)
      .expect(409);
    expect(r2.body.code).toBe('test_repair_unavailable');
    // A stale view of the task's repository is still refused first-hand (412).
    await alice
      .post(
        `/v1/tasks/${taskId}/runs`,
        { agentId: ids.hosted, testRepair: true, expectedRepositoryId: randomUUID() },
        h,
      )
      .expect(412);
    expect(await q('SELECT 1 FROM agent_runs WHERE task_id = ANY($1)', [[taskId, noRepo]])).toEqual(
      [],
    );

    script = () => ({ content: 'Nothing to do.' });
    const r = await run(taskId, ids.hosted!, true);
    expect(r.testRepair).toBe(true);
    const queued = (await eventsOf(r.id)).find((e) => e.type === 'RUN_QUEUED')!;
    expect(queued.payload.testRepair).toBe(true);
    // The database keeps it: neither the API role nor the worker role may change it.
    for (const role of ['app_runtime', 'aicos_worker']) {
      await db.su.query('BEGIN');
      try {
        await db.su.query(`SET LOCAL ROLE ${role}`);
        await expect(
          db.su.query('UPDATE agent_runs SET test_repair = false WHERE id = $1', [r.id]),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await db.su.query('ROLLBACK');
      }
    }
    // A run row without a test profile cannot carry it (CHECK).
    await expect(
      q(`UPDATE agent_runs SET test_profile = NULL WHERE id = $1`, [r.id]),
    ).rejects.toThrow(/agent_runs_test_repair_profile_check/);
    // Default: off.
    const off = await codingTask(id, 'Default off');
    const offRun = await run(off, ids.hosted!);
    expect(offRun.testRepair).toBe(false);
    expect(
      (await eventsOf(offRun.id)).find((e) => e.type === 'RUN_QUEUED')!.payload,
    ).not.toHaveProperty('testRepair');
  }, 120_000);
});

describe.skipIf(!dockerUp)('one repair of a failing final test', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: the failing report goes back once and the repaired code publishes ready, with both reports`, async () => {
      const { id, s } = await repository(`repair-${mode}`, BROKEN);
      repairPrompt = '';
      script = repairing(fixWith(FIXED));
      const taskId = await codingTask(id, `Repair ${mode}`);
      const r = await run(taskId, ids[mode]!, true);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(modelCalls.n).toBe(4);
      const o = await outcome(r.id);
      // Both reports, each bound to the revision it tested.
      expect(o.reports).toHaveLength(2);
      expect(o.reports[0]).toMatchObject({
        repair: 'offered',
        report: { outcome: 'failed', tests: 2, failed: 1 },
      });
      expect(o.reports[1]).toMatchObject({
        repair: 'after_repair',
        report: { outcome: 'passed', tests: 2, failed: 0 },
      });
      expect(o.reports[0]!.revision).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(o.reports[1]!.revision).not.toBe(o.reports[0]!.revision);
      expect(o.repairs).toHaveLength(1);
      expect(o.repairs[0]).toMatchObject({ revision: o.reports[0]!.revision });
      // The model saw the failing assertion as untrusted data.
      expect(repairPrompt).toContain('The pre-publication tests failed');
      expect(repairPrompt).toContain('trust="untrusted-data"');
      expect(repairPrompt).toContain('2 tests: 1 passed, 1 failed');
      // One ready pull request with the changed code; the evidence names both reports.
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]).toMatchObject({ draft: false, headBranch: `aicos/run-${r.id}` });
      expect(s.show(s.pulls[0]!.headSha, 'src/add.mjs')).toBe(FIXED.trim());
      expect(s.show(s.pulls[0]!.headSha, 'NOTES.md')).toBe('notes');
      expect(o.opened).toHaveLength(1);
      expect(o.opened[0]).toMatchObject({
        testsPassed: true,
        draft: false,
        revision: o.reports[1]!.revision,
        treeSha: git(s.dir, 'rev-parse', `${s.pulls[0]!.headSha}^{tree}`),
        testRepair: {
          firstReport: { outcome: 'failed', revision: o.reports[0]!.revision },
          changedByRepair: true,
        },
      });
      const ev = TaskEvidence.parse(
        (await alice.get(`/v1/tasks/${taskId}/evidence`, h).expect(200)).body,
      ).evidence.find((e) => e.evidenceType === 'provider_test');
      expect(ev?.summary).toMatchObject({
        outcome: 'passed',
        revision: o.reports[1]!.revision,
        testRepair: { firstReport: { outcome: 'failed' } },
      });
      expect(r.output).toContain('sandbox tests passed after one repair attempt');
    }, 240_000);
  }

  it('a second failure yields one draft pull request with both reports, and no further repair', async () => {
    const { id, s } = await repository('repair-twice', BROKEN);
    script = repairing(fixWith('export const add = (a, b) => a * b;\n'));
    const r = await run(await codingTask(id, 'Still broken'), ids.pooled!, true);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(modelCalls.n).toBe(4);
    const o = await outcome(r.id);
    expect(o.reports.map((x) => x.report.outcome)).toEqual(['failed', 'failed']);
    expect(o.repairs).toHaveLength(1);
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(true);
    expect(o.opened[0]).toMatchObject({
      testsPassed: false,
      draft: true,
      testRepair: { changedByRepair: true },
    });
    expect(r.output).toContain('sandbox tests FAILED after one repair attempt');
  }, 240_000);

  it('an unchanged tree after the repair turn publishes a draft once (same revision, no loop)', async () => {
    const { id, s } = await repository('repair-unchanged', BROKEN);
    script = repairing(() => ({ content: 'I see no problem.' }));
    const r = await run(await codingTask(id, 'Unchanged'), ids.hosted!, true);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(modelCalls.n).toBe(3);
    const o = await outcome(r.id);
    expect(o.reports).toHaveLength(2);
    expect(o.reports[1]!.revision).toBe(o.reports[0]!.revision);
    expect(o.opened[0]).toMatchObject({ draft: true, testRepair: { changedByRepair: false } });
    expect(s.pulls).toHaveLength(1);
  }, 240_000);

  it('exhausted allowance during the repair publishes the workspace as it stands, once', async () => {
    const { id, s } = await repository('repair-exhausted', BROKEN);
    // The repair turn only reads, step after step, until the step limit (8) is reached. ADR-0169:
    // it rotates two reads and a listing (the same unchanged page three turns running, or two
    // pages alternating (ADR-0177), would end the run).
    let flip = 0;
    const alternate = () => {
      const k = flip++ % 3;
      return {
        toolCalls: [
          k === 2
            ? call('workspace_list', {})
            : call('workspace_read', { path: k ? 'test/add.test.mjs' : 'src/add.mjs' }),
        ],
      };
    };
    script = (step, messages) => (step < 2 ? repairing(alternate)(step, messages) : alternate());
    const r = await run(await codingTask(id, 'Exhausted'), ids.hosted!, true);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(r.usage.steps).toBe(8);
    expect(modelCalls.n).toBe(8);
    const o = await outcome(r.id);
    expect(o.repairs).toHaveLength(1);
    expect(o.reports.map((x) => x.report.outcome)).toEqual(['failed', 'failed']);
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(true);
    expect(r.output).toContain(
      'The repair attempt stopped before the agent finished it (step limit of 8 reached)',
    );
  }, 240_000);

  it('no repair is offered when the final answer used the last step', async () => {
    const { id, s } = await repository('repair-last-step', BROKEN);
    script = (step) =>
      step < 7
        ? { toolCalls: [call('workspace_write', { path: `n${step}.md`, content: 'x' })] }
        : { content: 'Done.' };
    const r = await run(await codingTask(id, 'Last step'), ids.pooled!, true);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    const o = await outcome(r.id);
    expect(o.repairs).toEqual([]);
    expect(o.reports).toHaveLength(1);
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(true);
  }, 240_000);

  it('cancellation during the repair turn: no further model call and nothing published', async () => {
    const { id, s } = await repository('repair-cancel', BROKEN);
    script = repairing(() => {
      alice.post(`/v1/agent-runs/${currentRun}/cancel`, {}, h).then(
        () => undefined,
        () => undefined,
      );
      return { content: 'Fixed it, I think.', delayMs: 4000 };
    });
    const r = await run(await codingTask(id, 'Cancelled repair'), ids.hosted!, true);
    expect(r.state).toBe('cancelled');
    expect(modelCalls.n).toBe(3);
    const o = await outcome(r.id);
    expect(o.repairs).toHaveLength(1);
    expect(o.reports).toHaveLength(1);
    expect(o.opened).toEqual([]);
    expect(s.pulls).toEqual([]);
    expect(s.commits).toEqual([]);
  }, 240_000);

  it('without the option, a failing report is published as a draft directly', async () => {
    const { id, s } = await repository('repair-off', BROKEN);
    script = repairing(fixWith(FIXED));
    const r = await run(await codingTask(id, 'Option off'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(modelCalls.n).toBe(2);
    const o = await outcome(r.id);
    expect(o.repairs).toEqual([]);
    expect(o.reports).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(true);
  }, 240_000);

  it('missing dependencies (hosted) and an unsupported runner (pool) keep their outcomes, no repair', async () => {
    const missing = await repository('repair-missing', {
      'test_http.py':
        'import unittest\nimport requests\n\nclass T(unittest.TestCase):\n    def test_get(self):\n        self.assertTrue(requests)\n',
    });
    await setProfile(missing.id, 'python_unittest');
    script = repairing(fixWith(FIXED));
    const r1 = await run(await codingTask(missing.id, 'Missing deps'), ids.hosted!, true);
    expect(r1.state, r1.failureReason ?? '').toBe('succeeded');
    const o1 = await outcome(r1.id);
    expect(o1.repairs).toEqual([]);
    expect(o1.reports.map((x) => x.report.outcome)).toEqual(['missing_dependencies']);
    expect(missing.s.pulls[0]!.draft).toBe(true);

    const unsupported = await repository('repair-unsupported', {
      'test_a.py': 'import unittest\n',
    });
    await setProfile(unsupported.id, 'python_unittest');
    const r2 = await run(await codingTask(unsupported.id, 'Unsupported'), ids.pooled!, true);
    expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
    const o2 = await outcome(r2.id);
    expect(o2.repairs).toEqual([]);
    expect(o2.reports.map((x) => x.report.outcome)).toEqual(['unsupported_runner']);
    expect(modelCalls.n).toBe(2);
  }, 300_000);
});

describe.skipIf(!dockerUp)('verified publication recovery', () => {
  const oneWrite = (step: number): Step =>
    step === 0
      ? {
          toolCalls: [
            call('workspace_write', { path: 'src/add.mjs', content: FIXED, revision: BROKEN_REV }),
          ],
        }
      : { content: 'Fixed add.' };

  for (const mode of ['hosted', 'pooled'] as const)
    for (const method of ['commitToNewBranch', 'openPullRequest'] as const)
      it(`${mode}: a lost acknowledgement after ${method === 'commitToNewBranch' ? 'branch' : 'pull request'} creation recovers one pull request with the tested tree`, async () => {
        const { id, s } = await repository(`ack-${mode}-${method}`, BROKEN);
        script = oneWrite;
        hooks = { [method]: loseAck() };
        try {
          const r = await run(await codingTask(id, `Lost ack ${mode} ${method}`), ids[mode]!);
          expect(r.state, r.failureReason ?? '').toBe('succeeded');
          const o = await outcome(r.id);
          expect(s.commits).toHaveLength(1);
          expect(s.pulls).toHaveLength(1);
          expect(o.prs).toHaveLength(1);
          expect(o.prs[0]).toMatchObject({
            number: s.pulls[0]!.number,
            head_sha: s.pulls[0]!.headSha,
            head_branch: `aicos/run-${r.id}`,
          });
          expect(git(s.dir, 'rev-parse', `refs/heads/aicos/run-${r.id}`)).toBe(o.prs[0]!.head_sha);
          expect(s.show(o.prs[0]!.head_sha, 'src/add.mjs')).toBe(FIXED.trim());
          expect(o.opened[0]).toMatchObject({
            recovered: true,
            testsPassed: true,
            treeSha: git(s.dir, 'rev-parse', `${o.prs[0]!.head_sha}^{tree}`),
          });
        } finally {
          hooks = {};
        }
      }, 240_000);

  it('another run on the shared eight-character prefix is left alone (new runs use the full id)', async () => {
    const { id, s } = await repository('prefix', BROKEN);
    script = oneWrite;
    let theirs = '';
    hooks = {
      getBranchCommit: once(async (args, real, st) => {
        const legacy = String(args[0]).slice(0, 'aicos/run-'.length + 8);
        theirs = await plant(st, legacy, [{ path: 'src/other.js', content: 'other run\n' }]);
        return real(...args);
      }),
    };
    try {
      const r = await run(await codingTask(id, 'Prefix'), ids.hosted!);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]!.headBranch).toBe(`aicos/run-${r.id}`);
      expect(git(s.dir, 'rev-parse', `refs/heads/aicos/run-${r.id.slice(0, 8)}`)).toBe(theirs);
    } finally {
      hooks = {};
    }
  }, 240_000);

  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}: a branch carrying an extra changed file is a conflict with zero evidence`, async () => {
      const { id, s } = await repository(`extra-${mode}`, BROKEN);
      script = oneWrite;
      let planted = '';
      hooks = {
        getBranchCommit: once(async (args, real, st) => {
          planted = await plant(st, String(args[0]), [
            { path: 'src/add.mjs', content: FIXED },
            { path: 'src/extra.mjs', content: 'export const extra = 1;\n' },
          ]);
          return real(...args);
        }),
      };
      try {
        const taskId = await codingTask(id, `Extra file ${mode}`);
        const r = await run(taskId, ids[mode]!);
        expect(r.state).toBe('failed');
        expect(r.failureReason).toMatch(
          /^PublicationConflict: publication_conflict: the run branch already exists with other file content than the tested workspace/,
        );
        const o = await outcome(r.id);
        expect(o.conflicts).toHaveLength(1);
        expect(o.conflicts[0]).toMatchObject({
          kind: 'branch_other_tree',
          branch: `aicos/run-${r.id}`,
          observed: { branchSha: planted, pullRequest: null },
        });
        expect(o.opened).toEqual([]);
        expect(o.prs).toEqual([]);
        expect(s.pulls).toEqual([]);
        // Never overwritten.
        expect(git(s.dir, 'rev-parse', `refs/heads/aicos/run-${r.id}`)).toBe(planted);
        await noEvidence(taskId);
      } finally {
        hooks = {};
      }
    }, 240_000);

  it('hosted: a force-push between the branch check and the pull request lookup is a conflict', async () => {
    const { id, s } = await repository('force-push', BROKEN);
    script = oneWrite;
    let pushed = '';
    hooks = {
      openPullRequest: loseAck(),
      listBranchPullRequests: async (args, real, st) => {
        if (st.pulls.length && !pushed) {
          pushed = await plant(st, String(args[0]), [{ path: 'src/add.mjs', content: 'evil\n' }]);
          st.pulls[0]!.headSha = pushed;
        }
        return real(...args);
      },
    };
    try {
      const taskId = await codingTask(id, 'Force push');
      const r = await run(taskId, ids.hosted!);
      expect(r.state).toBe('failed');
      const o = await outcome(r.id);
      expect(o.conflicts[0]).toMatchObject({
        kind: 'pull_request_head_moved',
        observed: { pullRequest: { number: 1, headSha: pushed } },
      });
      expect(o.conflicts[0]!.observed).not.toMatchObject({ branchSha: pushed });
      expect(s.pulls).toHaveLength(1);
      expect(o.prs).toEqual([]);
      await noEvidence(taskId);
    } finally {
      hooks = {};
    }
  }, 240_000);

  for (const [mode, how] of [
    ['hosted', 'retargeted'],
    ['pooled', 'closed'],
  ] as const)
    it(`${mode}: a ${how} pull request has an explicit outcome and no second pull request`, async () => {
      const { id, s } = await repository(`pr-${how}`, BROKEN);
      script = oneWrite;
      let changed = false;
      hooks = {
        openPullRequest: loseAck(),
        listBranchPullRequests: async (args, real, st) => {
          if (st.pulls.length && !changed) {
            changed = true;
            if (how === 'retargeted') st.pulls[0]!.baseBranch = 'release';
            else st.pulls[0]!.state = 'closed';
          }
          return real(...args);
        },
      };
      try {
        const taskId = await codingTask(id, `PR ${how}`);
        const r = await run(taskId, ids[mode]!);
        expect(r.state).toBe('failed');
        const o = await outcome(r.id);
        expect(o.conflicts[0]).toMatchObject({
          kind: how === 'retargeted' ? 'pull_request_retargeted' : 'pull_request_closed',
          observed: { pullRequest: { number: 1 } },
        });
        expect(s.pulls).toHaveLength(1);
        expect(o.prs).toEqual([]);
        await noEvidence(taskId);
      } finally {
        hooks = {};
      }
    }, 240_000);
});

describe('workflow replay (ADR-0122)', () => {
  for (const name of ['agent-run-pre-test-repair', 'agent-run-pool-pre-test-repair'])
    it(`${name}: a coding run recorded before the change replays unchanged`, async () => {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      await Worker.runReplayHistory({ workflowsPath }, history, name);
    }, 60_000);

  it.skipIf(!dockerUp)(
    'the histories recorded here replay deterministically',
    async () => {
      const runs = await q<{ id: string }>(
        `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded','cancelled') ORDER BY created_at`,
        [tenant],
      );
      expect(runs.length).toBeGreaterThanOrEqual(10);
      const histories = await Promise.all(
        runs.map(async ({ id }) => ({
          workflowId: `agent-run-${id}`,
          history: await fetchHistory(`agent-run-${id}`),
        })),
      );
      let replayed = 0;
      for await (const r of Worker.runReplayHistories({ workflowsPath }, histories)) {
        expect(r.error, r.workflowId).toBeUndefined();
        replayed += 1;
      }
      expect(replayed).toBe(runs.length);
    },
    120_000,
  );
});
