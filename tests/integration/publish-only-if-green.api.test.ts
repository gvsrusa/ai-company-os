import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
  RunEvidence,
  RunFileStart,
  WorkerPoolIssued,
} from '@aicos/contracts';
import type { ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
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
 * ADR-0169 on both execution paths (the platform worker and in-process private pools over the
 * HTTPS job protocol), with real PostgreSQL, Keycloak tokens, Temporal, the REAL Docker sandbox
 * and REAL git fixtures (the GitHub API is a stand-in over the repository):
 *
 * 1. The choice is pinned at start (never changed later); refused without a repository or
 *    workspace tools; other tenant 404, auditor 403, wrong type 400.
 * 2. A failing, empty or timed-out final report withholds the publication: zero branch, commit
 *    or pull request writes, a retrievable report, and a fresh run inherits the exact edited and
 *    deleted paths. A repair to green publishes once; an exhausted repair allowance withholds.
 * 3. An older private worker never gets the work (the run ends at start; the lease passes such
 *    a publish job over); a worker that publishes anyway is refused and file recovery stays
 *    refused (an ambiguous provider write).
 * 4. Histories recorded here, and ones recorded before the change, replay unchanged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let idle: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let idleAlice: ApiClient;
let carol: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const taskQueue = `publish-gate-${randomUUID()}`;
const idleQueue = `publish-gate-idle-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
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
const eventsOf = (runId: string) =>
  q<{ seq: number; type: string; payload: Record<string, unknown> }>(
    'SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq',
    [runId],
  );
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;

const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  "test('zero', () => assert.equal(add(0, 0), 0));",
  '',
].join('\n');
const OLD_DOC = 'This document is obsolete.\n';
const BROKEN = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'test/add.test.mjs': ADD_TEST,
  'docs/old.md': OLD_DOC,
};
const STILL_BROKEN = 'export const add = (a, b) => a * b;\n';
const FIXED = 'export const add = (a, b) => a + b;\n';
const BROKEN_REV = fileRevision(BROKEN['src/add.mjs']);
const OLD_REV = fileRevision(OLD_DOC);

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

async function setTimeoutSeconds(repositoryId: string, timeoutSeconds: number) {
  const cur = RepositoryTestProfile.parse(
    (await alice.get(`/v1/repositories/${repositoryId}/test-profile`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/repositories/${repositoryId}/test-profile`,
      { runner: 'node_test', timeoutSeconds },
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

async function ready(taskId: string) {
  const t = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
    version: number;
    task?: { version: number };
  };
  const version = t.task?.version ?? t.version;
  await alice
    .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason: 'again' }, ifm(version))
    .expect(200);
}

async function run(
  taskId: string,
  agentId: string,
  opts: { testRepair?: boolean; publishOnlyIfGreen?: boolean; startFrom?: unknown } = {
    publishOnlyIfGreen: true,
  },
  timeoutMs = 240_000,
) {
  modelCalls.n = 0;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId, ...opts }, h).expect(202)).body,
  );
  expect(started.publishOnlyIfGreen).toBe(opts.publishOnlyIfGreen === true);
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

/** What a run recorded about its publication, and what reached the repository stand-in. */
async function outcome(runId: string) {
  const ev = await eventsOf(runId);
  return {
    ev,
    reports: ev
      .filter(
        (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
      )
      .map((e) => ({ seq: e.seq, ...e.payload }) as Record<string, unknown> & { seq: number }),
    withheld: ev.filter((e) => e.type === 'PUBLICATION_WITHHELD'),
    repairs: ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED'),
    opened: ev.filter((e) => e.type === 'PR_OPENED'),
    prs: await q('SELECT id FROM pull_requests WHERE run_id = $1', [runId]),
    evidence: await q(
      `SELECT e.id FROM evidence_records e JOIN pull_requests pr ON pr.id = e.subject_id
        WHERE pr.run_id = $1`,
      [runId],
    ),
  };
}

/** Nothing reached the repository: no branch, no commit, no pull request. */
function nothingWritten(s: RepoStandIn, runId: string) {
  expect(s.pulls).toHaveLength(0);
  expect(s.commits).toHaveLength(0);
  expect(
    spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/aicos/run-${runId}`], {
      cwd: s.dir,
    }).status,
  ).not.toBe(0);
  expect(git(s.dir, 'for-each-ref', '--format=%(refname)', 'refs/heads/')).toBe('refs/heads/main');
}

/** The run ended with the withheld report: one PUBLICATION_WITHHELD right after its report. */
async function expectWithheld(r: AgentRun, s: RepoStandIn, outcomeName: string) {
  expect(r.state, r.failureReason ?? '').toBe('failed');
  expect(r.outcome).toBe('failed');
  expect(r.failureReason).toMatch(
    /^publication_withheld: the run publishes only if the final tests pass, and on its final workspace revision sha256:[0-9a-f]{64} .*Nothing was written to the repository: no branch, no commit, no pull request\./,
  );
  expect(r.output).toContain('nothing was published: this run publishes only if they pass');
  const o = await outcome(r.id);
  expect(o.withheld).toHaveLength(1);
  const held = o.withheld[0]!;
  const last = o.reports.at(-1)!;
  expect(held.seq).toBe(last.seq + 1);
  expect(last).toMatchObject({ publication: 'withheld' });
  expect(held.payload).toMatchObject({
    revision: last.revision,
    artifactId: last.artifactId,
    report: { outcome: outcomeName, passed: false },
  });
  expect(o.opened).toHaveLength(0);
  expect(o.prs).toHaveLength(0);
  expect(o.evidence).toHaveLength(0);
  nothingWritten(s, r.id);
  // The report and its log stay retrievable: the evidence API cites it; the log is stored.
  const ev = RunEvidence.parse(
    (await alice.get(`/v1/agent-runs/${r.id}/evidence`, h).expect(200)).body,
  );
  expect(ev.withheld?.event.seq).toBe(held.seq);
  expect(ev.withheld?.place).toMatchObject({ seq: held.seq });
  expect(ev.testReports.map((t) => t.event.seq)).toContain(last.seq);
  const [log] = await q<{ sha256: string; kind: string }>(
    'SELECT sha256, kind FROM artifacts WHERE id = $1',
    [held.payload.artifactId],
  );
  expect(log).toMatchObject({ kind: 'test_log', sha256: held.payload.logSha256 });
  // ADR-0184: the terminal event cites this run's withholding as the deciding event.
  const terminal = o.ev.filter((e) => e.type === 'RUN_FAILED');
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.payload.publicationWithheld).toEqual({ seq: held.seq });
  expect(terminal[0]?.payload).not.toHaveProperty('repositoryChangeMissing');
  withheldRuns.push(r.id);
  return held;
}
/** ADR-0184: the runs that ended with a withheld publication. */
const withheldRuns: string[] = [];

/** The three-step script that edits one file, deletes another and finishes. */
const editAndDelete =
  (content: string, after: (step: number) => Step = () => ({ content: 'Done.' })) =>
  (step: number): Step =>
    step === 0
      ? {
          toolCalls: [
            call('workspace_write', { path: 'src/add.mjs', content, revision: BROKEN_REV }),
            call('workspace_delete', { path: 'docs/old.md', revision: OLD_REV }),
          ],
        }
      : after(step);

async function pool(name: string, version: string, opts: { ignoreGate?: boolean } = {}) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  tokens[name] = issued.token!;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  const acts = createPoolActivities({
    tenantId: tenant,
    modelFor: () => modelFor(),
    log: pino({ level: 'silent' }),
    repoFor,
    testRunners: ['node_test'],
  });
  // A worker that drops the choice and publishes anyway (what the platform must refuse).
  const activities = opts.ignoreGate
    ? {
        ...acts,
        poolPublish: (raw: unknown, signal?: AbortSignal) => {
          const rest = { ...(raw as Record<string, unknown>) };
          delete rest.onlyIfGreen;
          return acts.poolPublish(rest, signal);
        },
      }
    : acts;
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: issued.token!,
    version,
    activities: activities as typeof acts,
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 2,
  });
  const running = client.run();
  stops.push(async () => {
    client.stop();
    await running;
  });
  return issued.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  // Runs started through this API are dispatched to a queue no worker serves: they stay queued.
  idle = await startApi(db, { taskQueue: idleQueue });
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor });
  alice = await api.as('alice@alpha.test');
  idleAlice = await idle.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'publish-gate-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'publish-gate-other') };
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
  const ref = `env:${tenantSecretPrefix(tenant)}GATE_GH_TOKEN`;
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
  ids.pooled = await agent('pool-engineer', await pool('Pool', PRIVATE_WORKER_VERSION));
  ids.older = await agent('older-pool-engineer', await pool('Older', 'aicos-private-worker/1.1.0'));
  ids.rogue = await agent(
    'rogue-pool-engineer',
    await pool('Rogue', PRIVATE_WORKER_VERSION, { ignoreGate: true }),
  );
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await idle?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('the choice is pinned at start (ADR-0169)', () => {
  it('pinned on the run and in RUN_QUEUED; never changed later; refused without a repository or workspace tools; other tenant 404, auditor 403', async () => {
    const { id } = await repository('gate-pin', BROKEN);
    const taskId = await codingTask(id, 'Pinned');
    await carol
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, publishOnlyIfGreen: true }, h)
      .expect(403);
    await bob
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, publishOnlyIfGreen: true }, bh)
      .expect(404);
    await alice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: ids.hosted, publishOnlyIfGreen: 'yes' }, h)
      .expect(400);
    const noRepo = await codingTask(null, 'No repository');
    const r1 = await alice
      .post(`/v1/tasks/${noRepo}/runs`, { agentId: ids.hosted, publishOnlyIfGreen: true }, h)
      .expect(409);
    expect(r1.body.code).toBe('publish_gate_unavailable');
    const reader = await agent('reader', null, ['task_details']);
    const r2 = await alice
      .post(`/v1/tasks/${taskId}/runs`, { agentId: reader, publishOnlyIfGreen: true }, h)
      .expect(409);
    expect(r2.body.code).toBe('publish_gate_unavailable');
    expect(await q('SELECT 1 FROM agent_runs WHERE task_id = ANY($1)', [[taskId, noRepo]])).toEqual(
      [],
    );

    script = () => ({ content: 'Nothing to do.' });
    const r = await run(taskId, ids.hosted!);
    expect(r.publishOnlyIfGreen).toBe(true);
    // Nothing changed: nothing to publish, so nothing to withhold.
    expect(r.state).toBe('succeeded');
    const queued = (await eventsOf(r.id)).find((e) => e.type === 'RUN_QUEUED')!;
    expect(queued.payload.publishOnlyIfGreen).toBe(true);
    for (const role of ['app_runtime', 'aicos_worker']) {
      await db.su.query('BEGIN');
      try {
        await db.su.query(`SET LOCAL ROLE ${role}`);
        await expect(
          db.su.query('UPDATE agent_runs SET publish_only_if_green = false WHERE id = $1', [r.id]),
        ).rejects.toThrow(/permission denied/);
      } finally {
        await db.su.query('ROLLBACK');
      }
    }
    await expect(
      q(`UPDATE agent_runs SET test_repair = false, test_profile = NULL WHERE id = $1`, [r.id]),
    ).rejects.toThrow(/agent_runs_publish_only_if_green_profile_check/);
    // Another tenant cannot read the run's evidence.
    await bob.get(`/v1/agent-runs/${r.id}/evidence`, bh).expect(404);
    // Default: off.
    const off = await codingTask(id, 'Default off');
    const offRun = await run(off, ids.hosted!, {});
    expect(offRun.publishOnlyIfGreen).toBe(false);
    expect(
      (await eventsOf(offRun.id)).find((e) => e.type === 'RUN_QUEUED')!.payload,
    ).not.toHaveProperty('publishOnlyIfGreen');
  }, 180_000);
});

describe.skipIf(!dockerUp)('publish only if the final tests pass', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: a failing final test writes nothing; the report is kept; a fresh run inherits the exact edited and deleted paths`, async () => {
      const { id, s } = await repository(`gate-fail-${mode}`, BROKEN);
      script = editAndDelete(STILL_BROKEN);
      const taskId = await codingTask(id, `Withheld ${mode}`);
      const r = await run(taskId, ids[mode]!);
      expect(modelCalls.n).toBe(2);
      const held = await expectWithheld(r, s, 'failed');
      expect(held.payload).toMatchObject({ report: { tests: 2, failed: 1 } });
      expect(held.payload.deleted).toEqual([{ path: 'docs/old.md', sha256: sha(OLD_DOC) }]);
      if (mode === 'pooled') {
        const jobs = await q<{ needs: string[]; input: Record<string, unknown> }>(
          `SELECT needs, input FROM pool_jobs WHERE run_id = $1 AND kind = 'publish'`,
          [r.id],
        );
        expect(jobs).toHaveLength(1);
        expect(jobs[0]!.needs).toContain('publish_only_if_green');
        expect(jobs[0]!.input.onlyIfGreen).toBe(true);
      }
      // File recovery: the withheld publication is settled, so the attempt is eligible.
      const source = RunFileStart.parse(
        (await alice.get(`/v1/agent-runs/${r.id}/file-start`, h).expect(200)).body,
      );
      expect(source.source.refusal).toBeNull();
      expect(source.source.eligible).toBe(true);
      expect(source.source.lastTest).toMatchObject({ source: 'pre_publish', outcome: 'failed' });
      expect(
        source.source.files.map((f) => [f.path, f.sha256, f.deleted === true ? 'deleted' : '']),
      ).toEqual([
        ['src/add.mjs', sha(STILL_BROKEN), ''],
        ['docs/old.md', sha(OLD_DOC), 'deleted'],
      ]);
      // The fresh run starts from exactly those paths, fixes the code and publishes once.
      await ready(taskId);
      script = (step) =>
        step === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: FIXED,
                  revision: fileRevision(STILL_BROKEN),
                }),
              ],
            }
          : { content: 'Fixed.' };
      const fresh = await run(taskId, ids[mode]!, {
        publishOnlyIfGreen: true,
        startFrom: {
          runId: r.id,
          terminalSeq: source.source.terminal!.seq,
          manifestDigest: source.source.manifestDigest!,
        },
      });
      const pinned = await q<{ path: string; sha256: string; deleted: boolean }>(
        'SELECT path, sha256, deleted FROM run_file_start_files WHERE run_id = $1 ORDER BY ordinal',
        [fresh.id],
      );
      expect(pinned).toEqual([
        { path: 'src/add.mjs', sha256: sha(STILL_BROKEN), deleted: false },
        { path: 'docs/old.md', sha256: sha(OLD_DOC), deleted: true },
      ]);
      expect(fresh.state, fresh.failureReason ?? '').toBe('succeeded');
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]).toMatchObject({ draft: false });
      expect(s.show(s.pulls[0]!.headSha, 'src/add.mjs')).toBe(FIXED.trim());
      expect(
        spawnSync('git', ['cat-file', '-e', `${s.pulls[0]!.headSha}:docs/old.md`], { cwd: s.dir })
          .status,
      ).not.toBe(0);
      expect((await outcome(fresh.id)).withheld).toHaveLength(0);
    }, 420_000);

    it(`${mode}: a repair to green publishes exactly once, ready`, async () => {
      const { id, s } = await repository(`gate-repair-${mode}`, BROKEN);
      script = editAndDelete(STILL_BROKEN, (step) =>
        step === 1
          ? { content: 'Done.' }
          : step === 2
            ? {
                toolCalls: [
                  call('workspace_write', {
                    path: 'src/add.mjs',
                    content: FIXED,
                    revision: fileRevision(STILL_BROKEN),
                  }),
                ],
              }
            : { content: 'Fixed add.' },
      );
      const r = await run(await codingTask(id, `Repair ${mode}`), ids[mode]!, {
        testRepair: true,
        publishOnlyIfGreen: true,
      });
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(modelCalls.n).toBe(4);
      const o = await outcome(r.id);
      expect(o.repairs).toHaveLength(1);
      expect(o.withheld).toHaveLength(0);
      expect(o.reports.map((x) => (x.report as { outcome: string }).outcome)).toEqual([
        'failed',
        'passed',
      ]);
      expect(o.opened).toHaveLength(1);
      expect(o.prs).toHaveLength(1);
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]).toMatchObject({ draft: false, headBranch: `aicos/run-${r.id}` });
      expect(s.commits).toHaveLength(1);
      expect(s.show(s.pulls[0]!.headSha, 'src/add.mjs')).toBe(FIXED.trim());
    }, 300_000);
  }

  it('hosted: a suite with no tests is withheld (no_tests)', async () => {
    const { id, s } = await repository('gate-no-tests', {
      'src/add.mjs': BROKEN['src/add.mjs'],
      'docs/old.md': OLD_DOC,
    });
    script = editAndDelete(FIXED);
    const r = await run(await codingTask(id, 'No tests'), ids.hosted!);
    await expectWithheld(r, s, 'no_tests');
  }, 240_000);

  it('hosted: a suite that times out is withheld (timed_out)', async () => {
    const { id, s } = await repository('gate-timeout', {
      ...BROKEN,
      'test/slow.test.mjs': [
        "import test from 'node:test';",
        "test('waits', () => new Promise((r) => setTimeout(r, 600_000)));",
        '',
      ].join('\n'),
    });
    await setTimeoutSeconds(id, 30);
    script = editAndDelete(FIXED);
    const r = await run(await codingTask(id, 'Timeout'), ids.hosted!);
    const held = await expectWithheld(r, s, 'timed_out');
    expect(held.payload).toMatchObject({ report: { timedOut: true } });
  }, 300_000);

  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}: an exhausted repair allowance withholds the workspace instead of publishing it`, async () => {
      const { id, s } = await repository(`gate-exhausted-${mode}`, BROKEN);
      // The repair is offered, then the agent only lists files until its tool calls run out.
      script = editAndDelete(STILL_BROKEN, (step) =>
        step === 1
          ? { content: 'Done.' }
          : {
              toolCalls: [
                call('workspace_list', { path: 'src' }),
                call('workspace_list', { path: 'test' }),
              ],
            },
      );
      const r = await run(await codingTask(id, `Exhausted ${mode}`), ids[mode]!, {
        testRepair: true,
        publishOnlyIfGreen: true,
      });
      const held = await expectWithheld(r, s, 'failed');
      expect(held.payload.afterRepair).toBe(true);
      expect(r.output).toContain('The repair attempt stopped before the agent finished it');
      const o = await outcome(r.id);
      expect(o.repairs).toHaveLength(1);
      expect(o.reports).toHaveLength(2);
    }, 300_000);

  it('an older private worker never gets the work: the run ends at start, nothing is dispatched', async () => {
    const { id, s } = await repository('gate-older', BROKEN);
    script = editAndDelete(STILL_BROKEN);
    const r = await run(await codingTask(id, 'Older pool'), ids.older!);
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(
      /publish_gate_unavailable: this run publishes only if its final tests pass, and no worker of its private pool that can withhold a failing publication \(aicos-private-worker\/1\.2\.0 or later\) is online; nothing was started/,
    );
    expect(modelCalls.n).toBe(0);
    expect(await q('SELECT 1 FROM pool_jobs WHERE run_id = $1', [r.id])).toEqual([]);
    expect(await q(`SELECT 1 FROM run_effect_authorizations WHERE run_id = $1`, [r.id])).toEqual(
      [],
    );
    nothingWritten(s, r.id);
    // The same run started without the option works on that worker (the gate is the option's).
    script = () => ({ content: 'Nothing to change.' });
    const t2 = await codingTask(id, 'Older pool, no option');
    const r2 = await run(t2, ids.older!, {});
    expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
  }, 240_000);

  it('the lease passes a publish job that must be withheld over for an older or unrecognized worker', async () => {
    const pid = (
      await q<{ id: string }>(
        `SELECT id FROM worker_pools WHERE name = 'Older' AND tenant_id = $1`,
        [tenant],
      )
    )[0]!.id;
    const t = await codingTask(null, 'Gate lease');
    const queued = AgentRun.parse(
      (await idleAlice.post(`/v1/tasks/${t}/runs`, { agentId: ids.older }, h).expect(202)).body,
    );
    const [job] = await q<{ id: string; needs: string[] }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 5, 'publish', $5) RETURNING id, needs`,
      [tenant, p.company, pid, queued.id, JSON.stringify({ onlyIfGreen: true, paths: ['a'] })],
    );
    expect(job!.needs).toEqual(['publish_only_if_green']);
    const lease = (version: string) =>
      api.anon
        .post('/v1/worker-pools/jobs/lease', { version, waitSeconds: 0 })
        .set('Authorization', `Bearer ${tokens.Older}`);
    // The running 1.1.0 client of this pool polls too; neither it nor these leases take the job.
    for (const v of [
      'aicos-private-worker/1.1.0',
      'test-pool/1',
      'aicos-private-worker/1.2.0-rc.1',
    ])
      expect((await lease(v)).status).toBe(204);
    const [row] = await q<{ status: string; attempts: number; passed_over_version: string }>(
      'SELECT status, attempts, passed_over_version FROM pool_jobs WHERE id = $1',
      [job!.id],
    );
    expect(row).toMatchObject({ status: 'queued', attempts: 0 });
    expect(row!.passed_over_version).toMatch(/^(aicos-private-worker\/1\.|test-pool)/);
    // A release that has the feature takes it.
    const got = await lease(PRIVATE_WORKER_VERSION);
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ jobId: job!.id, kind: 'publish', attempt: 1 });
    await q(
      `UPDATE pool_jobs SET status = 'cancelled', lease_expires_at = NULL, finished_at = now() WHERE id = $1`,
      [job!.id],
    );
  }, 60_000);

  it('a worker that publishes anyway is refused; file recovery stays refused (unresolved provider write)', async () => {
    const { id, s } = await repository('gate-rogue', BROKEN);
    script = editAndDelete(STILL_BROKEN);
    const r = await run(await codingTask(id, 'Rogue pool'), ids.rogue!);
    expect(r.state).toBe('failed');
    expect(r.failureReason).toContain(
      'the private worker published although the run publishes only if the final tests pass and they did not',
    );
    // The provider write happened; the platform records no publication and no withholding.
    expect(s.pulls).toHaveLength(1);
    const o = await outcome(r.id);
    expect(o.withheld).toHaveLength(0);
    expect(o.prs).toHaveLength(0);
    const source = RunFileStart.parse(
      (await alice.get(`/v1/agent-runs/${r.id}/file-start`, h).expect(200)).body,
    );
    expect(source.source.eligible).toBe(false);
    expect(source.source.refusal?.code).toBe('publication_unresolved');
  }, 240_000);
});

describe.skipIf(!dockerUp)('the run finder (ADR-0184)', () => {
  it('Stopped because "Final tests withheld publication" finds exactly the withheld runs', async () => {
    const found: string[] = [];
    let cursor: string | null = null;
    do {
      const page = (
        await alice
          .get(
            `/v1/tenants/${tenant}/run-search?${new URLSearchParams({
              cause: 'publicationWithheld',
              limit: '5',
              ...(cursor ? { cursor } : {}),
            })}`,
          )
          .expect(200)
      ).body as {
        items: {
          id: string;
          run?: {
            stoppedBecause?: {
              publication?: { decided: { seq: number }; testResult: string | null };
            };
          };
        }[];
        nextCursor: string | null;
      };
      for (const i of page.items) {
        found.push(i.id);
        const held = (await outcome(i.id)).withheld[0];
        expect(i.run?.stoppedBecause?.publication?.decided.seq).toBe(held?.seq);
        expect(i.run?.stoppedBecause?.publication?.testResult).toBe(
          (held?.payload.report as { outcome?: string } | undefined)?.outcome,
        );
      }
      cursor = page.nextCursor;
    } while (cursor);
    // Repairs to green, ungated publications, the refused worker's run and the older pool's
    // run are not among them.
    expect(withheldRuns.length).toBeGreaterThanOrEqual(6);
    expect([...found].sort()).toEqual([...withheldRuns].sort());
  }, 60_000);
});

describe.skipIf(!dockerUp)('workflow replay (ADR-0169)', () => {
  for (const name of [
    'agent-run-pre-test-repair',
    'agent-run-pool-pre-test-repair',
    'agent-run-hosted-pre-window',
  ])
    it(`${name}: a run recorded before the change replays unchanged`, async () => {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      await Worker.runReplayHistory({ workflowsPath }, history, name);
    }, 60_000);

  it('the histories recorded here (withheld after verification included) replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded','cancelled') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(6);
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
  }, 180_000);
});
