import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  RunFileStart,
  RunFilesWritten,
  WorkerPoolIssued,
  WorkerPoolJob,
} from '@aicos/contracts';
import type { ChatMessage, ModelResponse, ToolCall } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { fetchHistory } from '../support/history.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0164 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol and the real Docker sandbox:
 *
 * 1. Hosted and on a 1.1.0 private pool (two workers, separate disks): stale revisions, missing
 *    paths, directories, traversal and a missing revision are refused without any record of a
 *    deletion; a tracked file is deleted from the revision read, the working copy is lost and
 *    rebuilt (on a pool: on another worker, compactly), the file is absent there, the tests pass
 *    without it, and the published Git tree no longer holds it. Files written, the test evidence
 *    and the pull request name the deleted path and its previous digest.
 * 2. Delete-then-recreate, and create-then-delete, on a pool: the final tree holds the recreated
 *    bytes and nothing of the transient file (no deletion of a path the base never had).
 * 3. A fresh run inheriting a deletion (ADR-0161) starts with the path absent and publishes
 *    without it.
 * 4. A job carrying a deletion is passed over by a 1.0.0 worker without consuming an attempt
 *    and leased by a 1.1.0 one; a run started with only a 1.0.0 worker online is not offered it.
 * 5. The histories recorded here replay deterministically.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const workflowsPath = fileURLToPath(new URL('../../apps/worker/src/workflows.ts', import.meta.url));

let db: TestDatabase;
let api: TestApi;
let idle: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let ialice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const tokens: Record<string, string> = {};
const poolRoots: Record<string, string[]> = {};
const taskQueue = `workspace-delete-${randomUUID()}`;
const idleQueue = `workspace-delete-idle-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
let current = '';

type Step = Partial<ModelResponse> & { delayMs?: number };
let script: (messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
const scripted = () => new ScriptedModel((_s, messages) => script(messages));
let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id: `call-${n++}`,
  name,
  arguments: args,
});

/** Answers each distinct conversation end once, in order (a retried call gets the same). */
function sequence(plan: ((messages: ChatMessage[]) => Step)[]) {
  const memo = new Map<string, Step>();
  let next = 0;
  return (messages: ChatMessage[]): Step => {
    const last = messages.at(-1)!;
    const key =
      last.role === 'tool'
        ? `tool:${last.toolCallId}`
        : `${last.role}:${createHash('sha256').update(last.content).digest('hex')}`;
    const hit = memo.get(key);
    if (hit) return { ...hit, delayMs: 0 };
    const f = plan[next] ?? (() => ({ content: 'Done.' }));
    next += 1;
    const step = f(messages);
    memo.set(key, step);
    return step;
  };
}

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
type Ev = { seq: number; type: string; payload: Record<string, unknown> };
const eventsOf = (runId: string) =>
  q<Ev>('SELECT seq, type, payload FROM run_events WHERE run_id = $1 ORDER BY seq', [runId]);
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

// ---------------------------------------------------------------- fixture
const VALUE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'base'));",
  '',
].join('\n');
/** An obsolete test that fails: the suite passes only once it is deleted. */
const OBSOLETE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "test('obsolete', () => assert.fail('this module was removed long ago'));",
  '',
].join('\n');
const OLD_FIXTURE = '{"old":true}\n';
const FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': VALUE_TEST,
  'test/obsolete.test.mjs': OBSOLETE_TEST,
  'fixtures/old.json': OLD_FIXTURE,
  'README.md': 'fixture\n',
};
const REV_OBSOLETE = fileRevision(OBSOLETE_TEST);
const REV_FIXTURE = fileRevision(OLD_FIXTURE);
const STALE = `sha256:${'5'.repeat(64)}`;

async function repository(name: string) {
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
  const s = repoStandIn('acme', name, FILES);
  standIns.set(`acme/${name}`, s);
  return { id, s };
}

async function agent(slug: string, workerPoolId: string | null, c: ApiClient = alice) {
  return (
    await c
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

async function codingTask(repositoryId: string, title: string, c: ApiClient = alice) {
  const t = await c
    .post(
      `/v1/projects/${p.commerceProject}/tasks`,
      { title, description: 'Change it.', acceptanceCriteria: ['Tests pass'], repositoryId },
      h,
    )
    .expect(201);
  await c
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  return t.body.id as string;
}

async function waitDone(runId: string) {
  const until = Date.now() + 540_000;
  for (;;) {
    const r = await alice.get(`/v1/agent-runs/${runId}`, h).expect(200);
    if (r.body.state !== 'queued' && r.body.state !== 'running') return AgentRun.parse(r.body);
    if (Date.now() > until) throw new Error(`run ${runId} did not finish`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

async function run(taskId: string, agentId: string, body: Record<string, unknown> = {}) {
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId, ...body }, h).expect(202)).body,
  );
  current = started.id;
  return waitDone(started.id);
}

const dataOf = (m: ChatMessage) => {
  if (m.content.startsWith('Refused:')) return { refused: m.content };
  return JSON.parse(m.content.split('\n')[1]!) as Record<string, unknown>;
};
const lastData = (messages: ChatMessage[]) =>
  dataOf([...messages].reverse().find((x) => x.role === 'tool')!);
function batchData(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i]!.role === 'tool'; i -= 1)
    out.unshift(dataOf(messages[i]!));
  return out;
}

/** A pool client over the HTTPS job protocol at a reported version, on its own fresh disk. */
async function poolClient(pool: string, token: string, version: string) {
  const url = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  const root = await mkdtemp(path.join(tmpdir(), 'delete-pool-'));
  (poolRoots[pool] ??= []).push(root);
  const client = createPoolClient({
    apiUrl: url,
    token,
    version,
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => scripted(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
      workspaceRoot: root,
    }),
    log: pino({ level: 'silent' }),
    concurrency: 1,
    waitSeconds: 1,
  });
  const running = client.run();
  let stopped = false;
  stops.push(async () => {
    if (stopped) return;
    stopped = true;
    client.stop();
    await running;
    await rm(root, { recursive: true, force: true });
  });
}

async function issuePool(name: string, version: string, c: ApiClient = alice, a: TestApi = api) {
  const issued = WorkerPoolIssued.parse(
    (await c.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  await a.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  return { id: issued.id, token: issued.token! };
}

/** Loses the run's working copy: the hosted one, or on every disk of the pool. */
function lose(pool: string | null) {
  const dirs = pool
    ? (poolRoots[pool] ?? []).map((r) => path.join(r, path.basename(workspaceDir(current))))
    : [workspaceDir(current)];
  for (const d of dirs)
    for (const x of ['', '.state.json']) rmSync(`${d}${x}`, { recursive: true, force: true });
}

/** Whether `ref` holds `file` in the fixture repository's real git tree. */
const inTree = (s: RepoStandIn, ref: string, file: string) =>
  execFileSync('git', ['-C', s.dir, 'ls-tree', '-r', '--name-only', ref])
    .toString('utf8')
    .split('\n')
    .includes(file);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  // A second API on a queue no platform worker serves: its runs stay queued (jobs placed here).
  idle = await startApi(db, { taskQueue: idleQueue });
  worker = await startTestWorker(db, taskQueue, () => scripted(), { repoFor });
  alice = await api.as('alice@alpha.test');
  ialice = await idle.as('alice@alpha.test');
  tenant = await createTenant(alice, 'workspace-delete-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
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
        maxSteps: 30,
        maxToolCalls: 60,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 900,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}WD_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-deleter', null);
  // Two 1.1.0 workers of one pool, each with its own disk.
  const fresh = await issuePool('Current pool', PRIVATE_WORKER_VERSION);
  await poolClient('current', fresh.token, PRIVATE_WORKER_VERSION);
  await poolClient('current', fresh.token, PRIVATE_WORKER_VERSION);
  ids.current = await agent('pool-deleter', fresh.id);
  // A pool whose only worker is 1.0.0 (guarded writes, no deletion).
  const older = await issuePool('Older pool', 'aicos-private-worker/1.0.0');
  await poolClient('older', older.token, 'aicos-private-worker/1.0.0');
  ids.older = await agent('older-pool-deleter', older.id);
  // A pool with no polling worker, for placed jobs (its runs are queued on the idle API).
  const placed = await issuePool('Placed pool', PRIVATE_WORKER_VERSION, ialice, idle);
  ids.placedPool = placed.id;
  tokens.placed = placed.token;
  ids.placed = await agent('placed-deleter', placed.id, ialice);
}, 300_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await idle?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

/**
 * Read the obsolete test; five refused deletions; lose the copy and delete it from the revision
 * read; lose the copy again and find it absent; run the tests; finish.
 */
function deleteScript(seen: Record<string, unknown>, pool: string | null) {
  return sequence([
    () => ({ toolCalls: [call('workspace_read', { path: 'test/obsolete.test.mjs' })] }),
    (m) => {
      seen.read = lastData(m);
      return {
        toolCalls: [
          call('workspace_delete', { path: 'test/obsolete.test.mjs', revision: STALE }),
          call('workspace_delete', { path: 'src/missing.mjs', revision: REV_OBSOLETE }),
          call('workspace_delete', { path: 'test', revision: REV_OBSOLETE }),
          call('workspace_delete', { path: '../outside.mjs', revision: REV_OBSOLETE }),
          call('workspace_delete', { path: 'test/obsolete.test.mjs' }),
        ],
      };
    },
    (m) => {
      seen.refused = batchData(m);
      lose(pool);
      return {
        toolCalls: [
          call('workspace_delete', {
            path: 'test/obsolete.test.mjs',
            revision: (seen.read as { revision: string }).revision,
          }),
        ],
      };
    },
    (m) => {
      seen.deleted = lastData(m);
      lose(pool);
      return {
        toolCalls: [
          call('workspace_read', { path: 'test/obsolete.test.mjs' }),
          call('workspace_list', { path: 'test' }),
        ],
      };
    },
    (m) => {
      seen.after = batchData(m);
      return { toolCalls: [call('run_tests')] };
    },
    (m) => {
      seen.tests = lastData(m);
      return { content: 'Removed the obsolete test.' };
    },
  ]);
}

async function expectDeleted(runId: string, seen: Record<string, unknown>, s: RepoStandIn) {
  const ev = await eventsOf(runId);
  const started = ev.find((e) => e.type === 'RUN_STARTED')!;
  expect(started.payload.offeredTools).toContain('workspace_delete');
  expect(seen.read).toMatchObject({ content: OBSOLETE_TEST, revision: REV_OBSOLETE });
  const [stale, missing, directory, outside, unrevised] = seen.refused as Record<string, unknown>[];
  expect(String(stale!.message)).toContain(`its revision is now ${REV_OBSOLETE}`);
  expect(String(missing!.message)).toContain('(no such file)');
  expect(String(directory!.message)).toMatch(/is a directory|not a regular file/);
  expect(String(outside!.message)).toMatch(/not allowed|escapes/);
  expect(String(unrevised!.message)).toContain('set revision');
  expect(seen.deleted).toEqual({ deleted: 'test/obsolete.test.mjs', revision: REV_OBSOLETE });
  // Rebuilt after the loss: the file is absent from the working copy.
  const [read, list] = seen.after as Record<string, unknown>[];
  expect(String(read!.message)).toContain('no such file');
  expect(list).toMatchObject({ files: ['test/value.test.mjs'] });
  expect(seen.tests).toMatchObject({ outcome: 'passed', tests: 1 });
  // Refusals are structured and record no operation; exactly one deletion is recorded.
  const failed = ev.filter(
    (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_delete',
  );
  expect(failed.map((e) => e.payload.refusal)).toEqual([
    'stale_revision',
    'not_found',
    'path_refused',
    'path_refused',
    'invalid_input',
  ]);
  const ok = ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_delete');
  expect(ok).toHaveLength(1);
  expect(ok[0]!.payload).toMatchObject({
    path: 'test/obsolete.test.mjs',
    deleted: true,
    previous: REV_OBSOLETE,
  });
  expect(ok[0]!.payload.artifactId).toBeUndefined();
  // The clean-copy test evidence names the deletion and its previous digest.
  const report = ev.find(
    (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
  )!;
  expect((report.payload.report as { outcome: string }).outcome).toBe('passed');
  expect(report.payload.deleted).toEqual([
    { path: 'test/obsolete.test.mjs', sha256: REV_OBSOLETE },
  ]);
  const opened = ev.find((e) => e.type === 'PR_OPENED')!;
  expect(opened.payload.deleted).toEqual(report.payload.deleted);
  expect(opened.payload.revision).toBe(report.payload.revision);
  // The published Git tree no longer holds the file; everything else is the base.
  expect(s.pulls).toHaveLength(1);
  expect(s.pulls[0]!.draft).toBe(false);
  expect(s.pulls[0]!.body).toContain(
    `Files deleted: \`test/obsolete.test.mjs\` (was \`${REV_OBSOLETE}\`)`,
  );
  const head = s.commits.at(-1)!;
  expect(inTree(s, head.sha, 'test/obsolete.test.mjs')).toBe(false);
  expect(inTree(s, head.baseSha, 'test/obsolete.test.mjs')).toBe(true);
  expect(s.show(head.sha, 'test/value.test.mjs')).toBe(VALUE_TEST.trim());
  const evidence = await q<{ evidence_type: string; summary: Record<string, unknown> }>(
    `SELECT e.evidence_type, e.summary FROM evidence_records e
       JOIN pull_requests pr ON pr.id = e.subject_id WHERE pr.run_id = $1 ORDER BY e.evidence_type`,
    [runId],
  );
  for (const e of evidence)
    expect(e.summary.deleted, e.evidence_type).toEqual([
      { path: 'test/obsolete.test.mjs', sha256: REV_OBSOLETE },
    ]);
  // Files written: the deletion, with the revision it deleted, tested and published.
  const files = RunFilesWritten.parse(
    (await alice.get(`/v1/agent-runs/${runId}/files`, h).expect(200)).body,
  );
  expect(files.files).toHaveLength(1);
  expect(files.files[0]).toMatchObject({
    path: 'test/obsolete.test.mjs',
    versionCount: 1,
    latest: {
      tool: 'workspace_delete',
      status: 'deleted',
      sha256: null,
      previous: REV_OBSOLETE,
      artifactId: null,
      tested: { outcome: 'passed' },
    },
  });
  expect(files.files[0]!.latest.published).not.toBeNull();
  // Nothing about the deletion is readable from another tenant.
  const bob = await api.as('bob@beta.test');
  await bob.get(`/v1/agent-runs/${runId}/files`, h).expect((r) => {
    expect([403, 404]).toContain(r.status);
  });
}

describe.skipIf(!dockerUp)('revision-checked deletion (ADR-0164)', () => {
  it('hosted: refusals change nothing; a deleted file stays deleted through a rebuild, the tests and the published tree', async () => {
    const { id, s } = await repository('delete-hosted');
    const seen: Record<string, unknown> = {};
    script = deleteScript(seen, null);
    const r = await run(await codingTask(id, 'Remove the obsolete test'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    await expectDeleted(r.id, seen, s);
  }, 400_000);

  it('1.1.0 private pool: the same, rebuilt compactly on another worker after the loss', async () => {
    const { id, s } = await repository('delete-pool');
    const seen: Record<string, unknown> = {};
    script = deleteScript(seen, 'current');
    const r = await run(await codingTask(id, 'Remove the obsolete test on a pool'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    await expectDeleted(r.id, seen, s);
    const jobs = await q<{ input: Record<string, unknown>; needs: string[]; attempts: number }>(
      `SELECT input, needs, attempts FROM pool_jobs WHERE run_id = $1 ORDER BY created_at`,
      [r.id],
    );
    // Every deletion job, and every job carrying the recorded deletion, needs a 1.1.0 worker.
    const deletes = jobs.filter((j) => j.input.name === 'workspace_delete');
    expect(deletes.length).toBeGreaterThanOrEqual(1);
    for (const j of deletes) expect(j.needs).toContain('workspace_delete');
    const after = jobs.filter(
      (j) =>
        (
          j.input.recovery as { manifest?: { history: { sha256: string | null }[] } } | undefined
        )?.manifest?.history.some((x) => x.sha256 === null) === true,
    );
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const j of after) {
      expect(j.needs).toEqual(expect.arrayContaining(['compact_recovery', 'workspace_delete']));
      expect(
        (j.input.recovery as { files: { path: string; content: string | null }[] }).files,
      ).toEqual([{ path: 'test/obsolete.test.mjs', content: null }]);
    }
    const publish = jobs.find((j) => Array.isArray(j.input.files))!;
    expect(publish.input.files).toEqual([{ path: 'test/obsolete.test.mjs', content: null }]);
    expect(publish.needs).toContain('workspace_delete');
  }, 400_000);

  it('1.1.0 private pool: delete then recreate, and create then delete, survive a rebuild', async () => {
    const { id, s } = await repository('delete-recreate');
    const seen: Record<string, unknown> = {};
    const RECREATED = '{"recreated":true}\n';
    script = sequence([
      () => ({
        toolCalls: [
          call('workspace_delete', { path: 'fixtures/old.json', revision: REV_FIXTURE }),
          call('workspace_write', { path: 'src/tmp.mjs', content: 'scratch\n', ifAbsent: true }),
        ],
      }),
      (m) => {
        seen.first = batchData(m);
        return {
          toolCalls: [
            // Absent now: a create, not a replacement of the deleted revision.
            call('workspace_write', {
              path: 'fixtures/old.json',
              content: 'x',
              revision: REV_FIXTURE,
            }),
            call('workspace_write', { path: 'fixtures/old.json', content: RECREATED }),
            call('workspace_delete', { path: 'src/tmp.mjs', revision: fileRevision('scratch\n') }),
            call('workspace_delete', { path: 'test/obsolete.test.mjs', revision: REV_OBSOLETE }),
          ],
        };
      },
      (m) => {
        seen.second = batchData(m);
        lose('current');
        return {
          toolCalls: [
            call('workspace_read', { path: 'fixtures/old.json' }),
            call('workspace_read', { path: 'src/tmp.mjs' }),
          ],
        };
      },
      (m) => {
        seen.after = batchData(m);
        return { content: 'Recreated the fixture.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Recreate the fixture'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    const [del, tmp] = seen.first as Record<string, unknown>[];
    expect(del).toEqual({ deleted: 'fixtures/old.json', revision: REV_FIXTURE });
    expect(tmp).toMatchObject({ written: 'src/tmp.mjs', created: true });
    const [replace, create, delTmp, delObsolete] = seen.second as Record<string, unknown>[];
    expect(String(replace!.message)).toContain('(no such file)');
    expect(create).toMatchObject({ written: 'fixtures/old.json', created: true });
    expect(delTmp).toMatchObject({ deleted: 'src/tmp.mjs' });
    expect(delObsolete).toMatchObject({ deleted: 'test/obsolete.test.mjs' });
    const [readFixture, readTmp] = seen.after as Record<string, unknown>[];
    expect(readFixture).toMatchObject({ content: RECREATED });
    expect(String(readTmp!.message)).toContain('no such file');
    // Published: the recreated bytes; neither the transient file nor a deletion of it.
    const head = s.commits.at(-1)!;
    expect(s.show(head.sha, 'fixtures/old.json')).toBe(RECREATED.trim());
    expect(inTree(s, head.sha, 'src/tmp.mjs')).toBe(false);
    expect(inTree(s, head.sha, 'test/obsolete.test.mjs')).toBe(false);
    const ev = await eventsOf(r.id);
    const opened = ev.find((e) => e.type === 'PR_OPENED')!;
    expect(opened.payload.deleted).toEqual([
      { path: 'test/obsolete.test.mjs', sha256: REV_OBSOLETE },
    ]);
    expect(s.pulls[0]!.body).toContain('Files changed: `fixtures/old.json`');
    expect(s.pulls[0]!.body).not.toContain('src/tmp.mjs');
    // Files written keeps every operation: deleted then written; written then deleted.
    const files = RunFilesWritten.parse(
      (await alice.get(`/v1/agent-runs/${r.id}/files`, h).expect(200)).body,
    );
    const byPath = new Map(files.files.map((f) => [f.path, f]));
    expect(byPath.get('fixtures/old.json')).toMatchObject({
      versionCount: 2,
      latest: { tool: 'workspace_write', status: 'available' },
      earlier: [{ tool: 'workspace_delete', status: 'deleted', previous: REV_FIXTURE }],
    });
    expect(byPath.get('src/tmp.mjs')).toMatchObject({
      versionCount: 2,
      latest: { tool: 'workspace_delete', status: 'deleted', previous: fileRevision('scratch\n') },
    });
    // Comparing a deletion with the write before it says why there is no diff.
    const tmpLatest = byPath.get('src/tmp.mjs')!.latest;
    const cmp = await alice
      .get(`/v1/agent-runs/${r.id}/files/compare?path=src%2Ftmp.mjs&seq=${tmpLatest.seq}`, h)
      .expect(200);
    expect(cmp.body).toMatchObject({ state: 'unavailable', unavailable: 'deleted' });
  }, 400_000);

  it('a fresh run inheriting a deletion starts with the path absent and publishes without it', async () => {
    const { id, s } = await repository('delete-inherit');
    const task = await codingTask(id, 'Drop the old fixture');
    // The attempt deletes the fixture and writes notes, then is cancelled (never published).
    script = sequence([
      () => ({
        toolCalls: [
          call('workspace_delete', { path: 'fixtures/old.json', revision: REV_FIXTURE }),
          call('workspace_write', { path: 'docs/notes.md', content: 'notes\n' }),
        ],
      }),
      () => ({ content: 'thinking', delayMs: 20_000 }),
    ]);
    const attempt = AgentRun.parse(
      (await alice.post(`/v1/tasks/${task}/runs`, { agentId: ids.hosted }, h).expect(202)).body,
    ).id;
    for (let i = 0; i < 200; i++) {
      const ev = await eventsOf(attempt);
      if (ev.filter((e) => e.type === 'TOOL_SUCCEEDED').length >= 2) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    await alice.post(`/v1/agent-runs/${attempt}/cancel`, {}, h).expect(202);
    expect((await waitDone(attempt)).state).toBe('cancelled');
    const t = (await alice.get(`/v1/tasks/${task}`, h).expect(200)).body.task as {
      state: string;
      version: number;
    };
    if (t.state !== 'ready')
      await alice
        .post(`/v1/tasks/${task}/transitions`, { to: 'ready', reason: 'again' }, ifm(t.version))
        .expect(200);
    const source = RunFileStart.parse(
      (await alice.get(`/v1/agent-runs/${attempt}/file-start`, h).expect(200)).body,
    );
    expect(source.source.eligible, JSON.stringify(source.source.refusal)).toBe(true);
    expect(source.source.files).toEqual([
      expect.objectContaining({
        path: 'fixtures/old.json',
        sha256: REV_FIXTURE,
        bytes: 0,
        deleted: true,
      }),
      expect.objectContaining({ path: 'docs/notes.md', sha256: fileRevision('notes\n') }),
    ]);
    const seen: Record<string, unknown> = {};
    script = sequence([
      (m) => {
        seen.notice = m
          .filter((x) => x.role === 'user')
          .map((x) => x.content)
          .join('\n');
        return {
          toolCalls: [
            call('workspace_read', { path: 'fixtures/old.json' }),
            call('workspace_read', { path: 'docs/notes.md' }),
          ],
        };
      },
      (m) => {
        seen.reads = batchData(m);
        return {
          toolCalls: [
            call('workspace_delete', { path: 'test/obsolete.test.mjs', revision: REV_OBSOLETE }),
          ],
        };
      },
      () => ({ content: 'Kept the deletion.' }),
    ]);
    const fresh = await run(task, ids.hosted!, {
      startFrom: {
        runId: attempt,
        terminalSeq: source.source.terminal!.seq,
        manifestDigest: source.source.manifestDigest!,
      },
    });
    expect(fresh.state, fresh.failureReason ?? '').toBe('succeeded');
    expect(String(seen.notice)).toContain('1 of them deleted');
    const [old, notes] = seen.reads as Record<string, unknown>[];
    expect(String(old!.message)).toContain('no such file');
    expect(notes).toMatchObject({ content: 'notes\n' });
    const pinned = await q<{ path: string; deleted: boolean; artifact_id: string | null }>(
      `SELECT path, deleted, artifact_id FROM run_file_start_files WHERE run_id = $1 ORDER BY ordinal`,
      [fresh.id],
    );
    expect(pinned).toEqual([
      { path: 'fixtures/old.json', deleted: true, artifact_id: null },
      expect.objectContaining({ path: 'docs/notes.md', deleted: false }),
    ]);
    const head = s.commits.at(-1)!;
    expect(inTree(s, head.sha, 'fixtures/old.json')).toBe(false);
    expect(inTree(s, head.sha, 'test/obsolete.test.mjs')).toBe(false);
    expect(s.show(head.sha, 'docs/notes.md')).toBe('notes');
    const ev = await eventsOf(fresh.id);
    const report = ev.find(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    )!;
    expect((report.payload.report as { outcome: string }).outcome).toBe('passed');
    expect(report.payload.deleted).toEqual([
      { path: 'fixtures/old.json', sha256: REV_FIXTURE },
      { path: 'test/obsolete.test.mjs', sha256: REV_OBSOLETE },
    ]);
    // The pinned deletion is checked against the source: a deletion it never recorded is refused.
    await expect(
      q(
        `INSERT INTO run_file_start_files (tenant_id, company_id, run_id, ordinal, path, sha256, size_bytes, source_seq, deleted)
         VALUES ($1, $2, $3, 9, 'README.md', $4, 0, 1, true)`,
        [tenant, p.company, fresh.id, fileRevision('fixture\n')],
      ),
    ).rejects.toThrow(/recorded no such deletion/);
  }, 400_000);

  it('a run started with only a 1.0.0 worker online is not offered the deletion', async () => {
    const { id } = await repository('delete-older');
    const seen: Record<string, unknown> = {};
    script = sequence([
      () => ({
        toolCalls: [call('workspace_delete', { path: 'fixtures/old.json', revision: REV_FIXTURE })],
      }),
      (m) => {
        seen.refused = lastData(m);
        return { content: 'Could not delete.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Older pool deletion'), ids.older!);
    const ev = await eventsOf(r.id);
    const started = ev.find((e) => e.type === 'RUN_STARTED')!;
    expect(started.payload.offeredTools ?? []).not.toContain('workspace_delete');
    expect(started.payload.offeredFeatures).toContain('write_precondition');
    expect(String((seen.refused as { refused: string }).refused)).toContain(
      'aicos-private-worker/1.1.0',
    );
    expect(
      ev.some((e) => e.type === 'TOOL_REJECTED' && e.payload.tool === 'workspace_delete'),
    ).toBe(true);
    const jobs = await q(
      `SELECT 1 FROM pool_jobs WHERE run_id = $1 AND input->>'name' = 'workspace_delete'`,
      [r.id],
    );
    expect(jobs).toHaveLength(0);
  }, 300_000);
});

describe('lease matching of jobs carrying a deletion (ADR-0164)', () => {
  const lease = (version: string) =>
    idle.anon
      .post('/v1/worker-pools/jobs/lease', { version, waitSeconds: 0 })
      .set('Authorization', `Bearer ${tokens.placed}`);
  const repo = { tenantId: '', runId: '', owner: 'acme', name: 'x', credentialRef: 'env:X_TOKEN' };
  const S = `sha256:${'1'.repeat(64)}`;

  it('a 1.0.0 worker passes every deletion-carrying job over without an attempt; 1.1.0 leases them', async () => {
    const { id: repositoryId } = await repository('delete-placed');
    // One open job per run: each placed job gets a queued run of its own (no worker serves it).
    const queued = async (i: number) =>
      AgentRun.parse(
        (
          await ialice
            .post(
              `/v1/tasks/${await codingTask(repositoryId, `Placed job ${i}`, ialice)}/runs`,
              { agentId: ids.placed },
              h,
            )
            .expect(202)
        ).body,
      ).id;
    const runIds = await Promise.all([0, 1, 2, 3, 4, 5].map(queued));
    const runId = runIds[0]!;
    const r = { ...repo, tenantId: tenant, runId };
    const forms: [string, Record<string, unknown>][] = [
      [
        'workspace_tool',
        {
          repo: r,
          name: 'workspace_delete',
          arguments: { path: 'a', revision: S },
          workspaceState: S,
        },
      ],
      [
        'workspace_tool',
        {
          repo: r,
          name: 'workspace_read',
          arguments: { path: 'a' },
          workspaceState: S,
          recovery: {
            baseSha: 'a'.repeat(40),
            tarballSha256: S,
            writes: [{ path: 'a', content: null }],
            operation: { seq: 1 },
          },
        },
      ],
      [
        'run_tests',
        {
          repo: r,
          name: 'run_tests',
          arguments: {},
          workspaceState: S,
          recovery: {
            baseSha: 'a'.repeat(40),
            tarballSha256: S,
            files: [{ path: 'a', content: null }],
            manifest: {
              v: 1,
              baseSha: 'a'.repeat(40),
              state: S,
              history: [{ path: 'a', sha256: null }],
              files: [{ path: 'a', sha256: null }],
            },
            operation: { seq: 1 },
          },
        },
      ],
      [
        'prepare_workspace',
        { repo: r, baseSha: 'a'.repeat(40), writes: [{ path: 'a', content: null }] },
      ],
      [
        'publish',
        { repo: r, baseSha: 'a'.repeat(40), paths: ['a'], files: [{ path: 'a', content: null }] },
      ],
    ];
    const placed: string[] = [];
    for (const [i, [kind, input]] of forms.entries()) {
      const [row] = await q<{ id: string; needs: string[]; operation: string }>(
        `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
         VALUES ($1, $2, $3, $4, 1, $5, $6) RETURNING id, needs, operation`,
        [tenant, p.company, ids.placedPool, runIds[i], kind, JSON.stringify(input)],
      );
      expect(row!.needs, kind).toContain('workspace_delete');
      placed.push(row!.id);
    }
    const ops = await q<{ operation: string }>(`SELECT operation FROM pool_jobs WHERE id = $1`, [
      placed[0],
    ]);
    expect(ops[0]!.operation).toBe('workspace_delete');
    // A job without a deletion is still leased by the older worker.
    const [plain] = await q<{ id: string; needs: string[] }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 1, 'workspace_tool', $5) RETURNING id, needs`,
      [
        tenant,
        p.company,
        ids.placedPool,
        runIds[5],
        JSON.stringify({
          repo: r,
          name: 'workspace_read',
          arguments: { path: 'a' },
          recovery: { writes: [{ path: 'a', content: '' }] },
        }),
      ],
    );
    expect(plain!.needs).not.toContain('workspace_delete');
    const older = await lease('aicos-private-worker/1.0.0').expect(200);
    expect(WorkerPoolJob.parse(older.body).jobId).toBe(plain!.id);
    expect((await lease('aicos-private-worker/1.0.0')).status).toBe(204);
    const rows = await q<{
      id: string;
      status: string;
      attempts: number;
      passed_over_version: string | null;
    }>(
      `SELECT id, status, attempts, passed_over_version FROM pool_jobs WHERE id = ANY($1::uuid[])`,
      [placed],
    );
    for (const row of rows) {
      expect(row.status).toBe('queued');
      expect(row.attempts).toBe(0);
      expect(row.passed_over_version).toBe('aicos-private-worker/1.0.0');
    }
    const leasedIds: string[] = [];
    for (let i = 0; i < placed.length; i++) {
      const got = await lease(PRIVATE_WORKER_VERSION).expect(200);
      leasedIds.push(WorkerPoolJob.parse(got.body).jobId);
    }
    expect(leasedIds.sort()).toEqual([...placed].sort());
  }, 300_000);
});

describe('workflow replay (ADR-0164)', () => {
  it('the histories recorded here replay deterministically', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded','cancelled') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(dockerUp ? 5 : 0);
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
