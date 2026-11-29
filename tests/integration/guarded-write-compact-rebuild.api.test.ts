import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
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
 * ADR-0159 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol and the real Docker sandbox:
 *
 * 1. Guarded whole-file writes, hosted and on a 1.0.0 private pool: read revision A, edit it to
 *    B, then a whole-file replacement built from A is refused (after the working copy was lost
 *    and rebuilt too) and B survives; two create-if-absent calls race (one creates, one is
 *    refused); replacing a missing file and a write without a revision over an existing file
 *    are refused; nothing refused
 *    creates a file version or moves the committed state.
 * 2. A run that recorded no such offer when it started keeps the plain write.
 * 3. Compact private rebuild: one file repaired until its write history is over the run's job
 *    limit while its final content fits. On a 1.0.0 pool every write is accepted, the copy is
 *    lost and rebuilt on a fresh disk from the latest content with a verified manifest, and the
 *    read, the tests and the publication see exactly the final bytes; every version stays
 *    recorded. On a 0.9.0 pool the existing limit refuses the writes that do not fit.
 * 4. The histories recorded here and earlier fixtures replay deterministically.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const workflowsPath = fileURLToPath(new URL('../../apps/worker/src/workflows.ts', import.meta.url));

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const poolRoots: Record<string, string[]> = {};
const taskQueue = `guarded-write-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
/** The run whose script is running (set when it starts). */
let current = '';

/** The private job limit the platform measures writes against in this test. */
const LIMIT = 40_000;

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
  "test('value', () => assert.equal(v, 'final'));",
  '',
].join('\n');
const A = "export const v = 'base';\n";
const B = "export const v = 'B';\n";
const FINAL = "export const v = 'final';\n";
const FILES = { 'src/value.mjs': A, 'test/value.test.mjs': VALUE_TEST, 'README.md': 'fixture\n' };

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

async function agent(slug: string, workerPoolId: string | null) {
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

async function run(taskId: string, agentId: string, during?: (runId: string) => Promise<void>) {
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  current = started.id;
  const side = during?.(started.id);
  const until = Date.now() + 540_000;
  for (;;) {
    const r = await alice.get(`/v1/agent-runs/${started.id}`, h).expect(200);
    if (r.body.state !== 'queued' && r.body.state !== 'running') {
      await side;
      return AgentRun.parse(r.body);
    }
    if (Date.now() > until) throw new Error(`run ${started.id} did not finish`);
    await new Promise((res) => setTimeout(res, 250));
  }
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
  const root = await mkdtemp(path.join(tmpdir(), 'guarded-pool-'));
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

async function issuePool(name: string, version: string) {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  await api.anon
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

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, () => scripted(), {
    repoFor,
    poolWriteLimitBytes: LIMIT,
  });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'guarded-write-tenant');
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
  const ref = `env:${tenantSecretPrefix(tenant)}GW_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-guarded', null);
  // Two 1.0.0 workers of one pool, each with its own disk.
  const fresh = await issuePool('Current pool', PRIVATE_WORKER_VERSION);
  await poolClient('current', fresh.token, PRIVATE_WORKER_VERSION);
  await poolClient('current', fresh.token, PRIVATE_WORKER_VERSION);
  ids.current = await agent('pool-guarded', fresh.id);
  const older = await issuePool('Older pool', 'aicos-private-worker/0.9.0');
  await poolClient('older', older.token, 'aicos-private-worker/0.9.0');
  ids.older = await agent('older-pool-writer', older.id);
}, 300_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

const REV_A = fileRevision(A);
const MISSING_REV = `sha256:${'7'.repeat(64)}`;

/**
 * Read A, edit to B, lose the copy, replace from A (refused), read B back; then the race, a
 * missing target, an unguarded call and a create over an existing file; finally replace B with
 * the final content and finish.
 */
function staleScript(seen: Record<string, unknown>, pool: string | null) {
  return sequence([
    () => ({ toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] }),
    (m) => {
      seen.read = lastData(m);
      return {
        toolCalls: [
          call('workspace_edit', {
            path: 'src/value.mjs',
            revision: (seen.read as { revision: string }).revision,
            oldText: "'base'",
            newText: "'B'",
          }),
        ],
      };
    },
    (m) => {
      seen.edit = lastData(m);
      // The working copy is lost (a repair turn, a restart): the next call rebuilds it.
      lose(pool);
      return {
        toolCalls: [
          call('workspace_write', {
            path: 'src/value.mjs',
            content: "export const v = 'from A';\n",
            revision: REV_A,
          }),
        ],
      };
    },
    (m) => {
      seen.stale = lastData(m);
      lose(pool);
      return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
    },
    (m) => {
      seen.after = lastData(m);
      return {
        toolCalls: [
          call('workspace_write', { path: 'src/new.mjs', content: 'one\n', ifAbsent: true }),
          call('workspace_write', { path: 'src/new.mjs', content: 'two\n', ifAbsent: true }),
          call('workspace_write', {
            path: 'src/missing.mjs',
            content: 'x\n',
            revision: MISSING_REV,
          }),
          call('workspace_write', { path: 'src/value.mjs', content: 'unguarded\n' }),
          call('workspace_write', { path: 'README.md', content: 'x\n', ifAbsent: true }),
        ],
      };
    },
    (m) => {
      seen.batch = batchData(m);
      return {
        toolCalls: [
          call('workspace_write', {
            path: 'src/value.mjs',
            content: FINAL,
            revision: (seen.edit as { sha256: string }).sha256,
          }),
        ],
      };
    },
    (m) => {
      seen.final = lastData(m);
      return { content: 'Done.' };
    },
  ]);
}

async function expectStale(runId: string, seen: Record<string, unknown>, s: RepoStandIn) {
  const ev = await eventsOf(runId);
  const started = ev.find((e) => e.type === 'RUN_STARTED')!;
  expect(started.payload.offeredFeatures).toContain('write_precondition');
  expect(seen.read).toMatchObject({ content: A, revision: REV_A });
  expect(seen.edit).toMatchObject({ edited: 'src/value.mjs', sha256: fileRevision(B) });
  expect(String((seen.stale as { message: string }).message)).toMatch(
    new RegExp(
      `^the file changed since revision sha256:[0-9a-f]{12}… \\(its revision is now ${fileRevision(B)}\\); nothing was written`,
    ),
  );
  // B survived the stale replacement and the rebuild.
  expect(seen.after).toMatchObject({ content: B, revision: fileRevision(B) });
  const [first, second, missing, unguarded, exists] = seen.batch as Record<string, unknown>[];
  expect(first).toEqual({
    written: 'src/new.mjs',
    sha256: fileRevision('one\n'),
    revision: fileRevision('one\n'),
    created: true,
  });
  expect(String(second!.message)).toContain(
    `file exists; its revision is ${fileRevision('one\n')}`,
  );
  expect(String(missing!.message)).toContain('(no such file)');
  // Without a revision a write only creates: it cannot replace the file.
  expect(String(unguarded!.message)).toContain(`file exists; its revision is ${fileRevision(B)}`);
  expect(String(exists!.message)).toContain('file exists');
  expect(seen.final).toMatchObject({ written: 'src/value.mjs', revision: fileRevision(FINAL) });
  // Refusals are structured and record no file version: three versions in all.
  const failed = ev.filter((e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_write');
  expect(failed.map((e) => e.payload.refusal)).toEqual([
    'stale_revision',
    'file_exists',
    'not_found',
    'file_exists',
    'file_exists',
  ]);
  const ok = ev.filter(
    (e) =>
      e.type === 'TOOL_SUCCEEDED' &&
      (e.payload.tool === 'workspace_write' || e.payload.tool === 'workspace_edit'),
  );
  expect(ok.map((e) => [e.payload.path, e.payload.sha256])).toEqual([
    ['src/value.mjs', fileRevision(B)],
    ['src/new.mjs', fileRevision('one\n')],
    ['src/value.mjs', fileRevision(FINAL)],
  ]);
  expect(ok[1]!.payload).toMatchObject({ precondition: 'absent' });
  expect(ok[2]!.payload).toMatchObject({ precondition: 'revision', replaced: fileRevision(B) });
  const versions = await q<{ n: string }>(
    `SELECT count(*) AS n FROM artifacts WHERE run_id = $1 AND kind = 'file_content'`,
    [runId],
  );
  expect(Number(versions[0]!.n)).toBe(3);
  // The publication carries exactly the final bytes.
  expect(s.pulls).toHaveLength(1);
  const head = s.commits.at(-1)!;
  expect(s.show(head.sha, 'src/value.mjs')).toBe(FINAL.trim());
  expect(s.show(head.sha, 'src/new.mjs')).toBe('one');
}

describe.skipIf(!dockerUp)('guarded whole-file writes (ADR-0159)', () => {
  it('hosted: a replacement built from an older read is refused and the later edit survives a rebuild', async () => {
    const { id, s } = await repository('guarded-hosted');
    const seen: Record<string, unknown> = {};
    script = staleScript(seen, null);
    const r = await run(await codingTask(id, 'Guarded hosted write'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    await expectStale(r.id, seen, s);
  }, 300_000);

  it('1.0.0 private pool: the same, checked before any pool job where the records know the file', async () => {
    const { id, s } = await repository('guarded-pool');
    const seen: Record<string, unknown> = {};
    script = staleScript(seen, 'current');
    const r = await run(await codingTask(id, 'Guarded pool write'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    await expectStale(r.id, seen, s);
    const jobs = await q<{ input: Record<string, unknown>; status: string; needs: string[] }>(
      `SELECT input, status, needs FROM pool_jobs WHERE run_id = $1 AND operation = 'workspace_write' AND NOT input ? 'recovery' ORDER BY created_at`,
      [r.id],
    );
    // The stale replacement, the second create, the unguarded call: refused on the platform
    // (no job). The first create, the missing target, the create over a base file and the
    // final replacement reach the pool with their guard, each needing a 1.0.0 worker.
    expect(jobs.map((j) => (j.input.arguments as { path: string }).path)).toEqual([
      'src/new.mjs',
      'src/missing.mjs',
      'README.md',
      'src/value.mjs',
    ]);
    for (const j of jobs) {
      expect(j.input.writeGuard).toBeDefined();
      expect(j.needs).toContain('write_precondition');
    }
    // The read after the loss was recovered from the latest content with a manifest.
    const recoveries = await q<{ input: { recovery: Record<string, unknown> } }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND input ? 'recovery' ORDER BY created_at`,
      [r.id],
    );
    expect(recoveries.length).toBeGreaterThanOrEqual(1);
    for (const j of recoveries) {
      expect(j.input.recovery.manifest).toBeDefined();
      expect(j.input.recovery.writes).toBeUndefined();
    }
  }, 300_000);

  it('a run that recorded no offer when it started keeps the plain whole-file write', async () => {
    const { id, s } = await repository('guarded-old-contract');
    const seen: Record<string, unknown> = {};
    script = sequence([
      // Held while the start record is set back to the contract of an earlier release.
      () => ({ toolCalls: [call('task_details')], delayMs: 4000 }),
      () => ({
        toolCalls: [call('workspace_write', { path: 'src/value.mjs', content: FINAL })],
      }),
      (m) => {
        seen.write = lastData(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Old contract write'), ids.hosted!, async (runId) => {
      for (let i = 0; i < 40; i++) {
        const started = (await eventsOf(runId)).find((e) => e.type === 'RUN_STARTED');
        if (started) break;
        await new Promise((res) => setTimeout(res, 100));
      }
      // TEST-ONLY, in this test's own database: the record a run started before ADR-0159 has.
      await q('ALTER TABLE run_events DISABLE TRIGGER run_events_immutable');
      try {
        await q(
          `UPDATE run_events SET payload = payload - 'offeredFeatures' WHERE run_id = $1 AND type = 'RUN_STARTED'`,
          [runId],
        );
      } finally {
        await q('ALTER TABLE run_events ENABLE TRIGGER run_events_immutable');
      }
    });
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.write).toEqual({ written: 'src/value.mjs', sha256: fileRevision(FINAL) });
    expect(s.show(s.commits.at(-1)!.sha, 'src/value.mjs')).toBe(FINAL.trim());
  }, 300_000);
});

/** ~12 KB of content: three such writes fit the limit's history, four do not. */
const big = (i: number) => `export const v = '${String(i).repeat(12_000)}';\n`;

/** Repairs one file five times (each from the revision it last wrote), then the final content. */
function repairScript(seen: Record<string, unknown>, pool: string) {
  let rev = REV_A;
  const writeOf = (content: string) => () => ({
    toolCalls: [call('workspace_write', { path: 'src/value.mjs', content, revision: rev })],
  });
  const after = (key: string, next: () => Step) => (m: ChatMessage[]) => {
    const d = lastData(m);
    seen[key] = d;
    if (typeof d.revision === 'string') rev = d.revision;
    else if (typeof d.sha256 === 'string') rev = d.sha256;
    return next();
  };
  return sequence([
    writeOf(big(1)),
    after('w1', writeOf(big(2))),
    after('w2', writeOf(big(3))),
    after('w3', writeOf(big(4))),
    after('w4', writeOf(big(5))),
    after('w5', writeOf(FINAL)),
    after('final', () => {
      lose(pool);
      return { toolCalls: [call('workspace_read', { path: 'src/value.mjs' })] };
    }),
    after('read', () => ({ toolCalls: [call('run_tests')] })),
    after('tests', () => ({ content: 'Done.' })),
  ]);
}

describe.skipIf(!dockerUp)('compact private rebuild (ADR-0159)', () => {
  it('1.0.0: repeated repairs past the history limit; the copy is rebuilt from the latest content and published', async () => {
    const { id, s } = await repository('compact-current');
    const seen: Record<string, unknown> = {};
    script = repairScript(seen, 'current');
    const r = await run(await codingTask(id, 'Compact rebuild'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    for (const k of ['w1', 'w2', 'w3', 'w4', 'w5', 'final'])
      expect(seen[k], k).toMatchObject({ written: 'src/value.mjs' });
    expect(seen.read).toMatchObject({ content: FINAL });
    expect(seen.tests).toMatchObject({ outcome: 'passed', tests: 1 });
    const ev = await eventsOf(r.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload.offeredFeatures).toEqual(
      expect.arrayContaining(['write_precondition', 'compact_recovery']),
    );
    // Every version stays recorded (the inspector keeps the full history).
    const writes = ev.filter(
      (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write',
    );
    expect(writes.map((e) => e.payload.sha256)).toEqual(
      [big(1), big(2), big(3), big(4), big(5), FINAL].map((c) => fileRevision(c)),
    );
    const fullHistory = Buffer.byteLength(
      JSON.stringify([1, 2, 3, 4, 5].map((i) => ({ path: 'src/value.mjs', content: big(i) }))),
    );
    expect(fullHistory).toBeGreaterThan(LIMIT);
    // The lost copy was rebuilt in one job from the latest content and its manifest.
    const recoveries = await q<{
      input: {
        name: string;
        workspaceState: string;
        recovery: {
          files?: { path: string; content: string }[];
          writes?: unknown;
          manifest: { state: string; history: { path: string; sha256: string }[] };
        };
      };
      needs: string[];
      status: string;
    }>(
      `SELECT input, needs, status FROM pool_jobs WHERE run_id = $1 AND input ? 'recovery' ORDER BY created_at`,
      [r.id],
    );
    // Two workers with separate disks: any operation may need a rebuild; each is compact.
    for (const j of recoveries) {
      expect(j.needs).toContain('compact_recovery');
      expect(j.input.recovery.writes).toBeUndefined();
    }
    const rec = recoveries.find((j) => j.input.name === 'workspace_read')!;
    expect(rec).toBeDefined();
    expect(rec.status).toBe('completed');
    expect(rec.needs).toContain('compact_recovery');
    expect(rec.input.recovery.writes).toBeUndefined();
    expect(rec.input.recovery.files).toEqual([{ path: 'src/value.mjs', content: FINAL }]);
    expect(rec.input.recovery.manifest.history).toHaveLength(6);
    expect(rec.input.recovery.manifest.state).toBe(rec.input.workspaceState);
    expect(Buffer.byteLength(JSON.stringify(rec.input))).toBeLessThan(LIMIT);
    // The publication and its clean-copy test hold exactly the final bytes.
    expect(s.pulls).toHaveLength(1);
    expect(s.pulls[0]!.draft).toBe(false);
    expect(s.show(s.commits.at(-1)!.sha, 'src/value.mjs')).toBe(FINAL.trim());
  }, 400_000);

  it('0.9.0: the same writes keep the existing history limit', async () => {
    const { id } = await repository('compact-older');
    const seen: Record<string, unknown> = {};
    script = repairScript(seen, 'older');
    const r = await run(await codingTask(id, 'Full-history rebuild'), ids.older!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    const ev = await eventsOf(r.id);
    const started = ev.find((e) => e.type === 'RUN_STARTED')!;
    expect(started.payload.offeredFeatures ?? []).not.toContain('compact_recovery');
    expect(started.payload.offeredFeatures ?? []).not.toContain('write_precondition');
    expect(seen.w1).toMatchObject({ written: 'src/value.mjs' });
    expect(seen.w2).toMatchObject({ written: 'src/value.mjs' });
    expect(seen.w3).toMatchObject({ written: 'src/value.mjs' });
    for (const k of ['w4', 'w5'])
      expect(String((seen[k] as { message: string }).message), k).toMatch(
        /recorded write history \d+ bytes, more than the 40000-byte limit/,
      );
    expect(seen.final).toMatchObject({ written: 'src/value.mjs' });
    expect(seen.read).toMatchObject({ content: FINAL });
    // Its rebuild carried every write.
    const recoveries = await q<{ input: { recovery: { writes?: unknown[]; manifest?: unknown } } }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND input ? 'recovery'`,
      [r.id],
    );
    expect(recoveries.length).toBeGreaterThanOrEqual(1);
    for (const j of recoveries) expect(j.input.recovery.manifest).toBeUndefined();
    expect(recoveries.at(-1)!.input.recovery.writes).toHaveLength(4);
  }, 400_000);
});

describe('workflow replay (ADR-0159)', () => {
  for (const name of ['agent-run-pool-pre-test-repair', 'agent-run-hosted-pre-window'])
    it(`${name}: a run recorded before the change replays unchanged`, async () => {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      await Worker.runReplayHistory({ workflowsPath }, history, name);
    }, 60_000);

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
