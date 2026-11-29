import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelResponse, ToolCall } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { SEARCH_SCAN_BYTES } from '../../apps/worker/src/workspace-search.js';
import { stateOf } from '../../apps/worker/src/working-copy.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0151 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol and the real Docker sandbox:
 *
 * 1. Hosted and on a 0.8.0 private worker: a literal search finds text in a file the run edited
 *    (a match spanning a read chunk) with the same results after the working copy is lost and
 *    rebuilt; punctuation is literal, binary files and blocked directories are skipped or
 *    refused, a match-free scan stops at its byte budget and says so, a cursor reused after a
 *    write is refused. One 64-byte page with its revision and a search offset are enough to edit
 *    one of several identical occurrences in the middle of a 150 KB file; a byte-order-mark-only
 *    file and a page ending at a 4-byte character keep exact offsets; a write between read and
 *    edit and binary input are refused with nothing written; the published bytes are exactly
 *    the intended ones.
 * 2. A 0.7.0 private worker: neither the search nor the page revision is offered, and calls to
 *    them are refused without a pool job. A pool where an old and a new worker poll: the old
 *    one is never given the search job and consumes no attempt.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `workspace-search-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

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
const VALUE = "export const v = 'base';\n";
/** ~150 KB; "TARGET" occurs on 9 lines (k = 300, 900, …, 5100); the 5th is the middle one. */
const row = (k: number) =>
  `row ${String(k).padStart(5, '0')} ${k % 600 === 300 ? 'TARGET' : 'filler'} ééééé\n`;
const BIG = Array.from({ length: 5400 }, (_, k) => row(k)).join('');
const BOM = '\uFEFF';
const BOM_EDITED = '\uFEFF// header\n';
/** A 4-byte character at bytes 62-65: a 64-byte first page ends before it. */
const SPAN = `${'a'.repeat(62)}😀${'b'.repeat(40)}\n`;
const SPAN_REWRITTEN = `${'c'.repeat(10)}\n`;
const ERRORS = "throw new Error('order.total must be > 0 (code: E_TOTAL)');\n";
const PUNCT = "'order.total must be > 0 (code: E_TOTAL)'";
const BLOB = 'GIF89a\u0000\u0001fieldName\u0000';
/**
 * A file the run edits: the literal it puts in begins 5 bytes before the end of the first read
 * chunk (the edit's arguments stay small; a private worker's tool arguments are bounded).
 */
const SPANNING = 'spanning_literal_µ';
const CHUNKY = `${'é'.repeat(32_765)}xPLACEHOLDER\n`;
const CHUNKY_EDITED = `${'é'.repeat(32_765)}x${SPANNING}\n`;
const FILES = {
  'src/value.mjs': VALUE,
  'src/big.txt': BIG,
  'src/bom.txt': BOM,
  'src/span.txt': SPAN,
  'src/chunky.txt': CHUNKY,
  'src/errors.js': ERRORS,
  'assets/blob.bin': BLOB,
  '.github/workflows/ci.yml': 'name: fieldName\n',
  'budget/f1.txt': 'q'.repeat(1_400_000),
  'budget/f2.txt': 'q'.repeat(1_400_000),
  'budget/f3.txt': 'q'.repeat(1_400_000),
  'test/value.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { v } from '../src/value.mjs';",
    "test('value', () => assert.equal(v, 'base'));",
    '',
  ].join('\n'),
};
const bigBytes = Buffer.from(BIG, 'utf8');
const targets: number[] = [];
for (let i = bigBytes.indexOf('TARGET'); i >= 0; i = bigBytes.indexOf('TARGET', i + 1))
  targets.push(i);
const MIDDLE = targets[4]!;
const BIG_EDITED = Buffer.concat([
  bigBytes.subarray(0, MIDDLE),
  Buffer.from('CHANGED ✓'),
  bigBytes.subarray(MIDDLE + 6),
]);

const bytesAt = (s: RepoStandIn, ref: string, file: string) =>
  spawnSync('git', ['-C', s.dir, 'show', `${ref}:${file}`], { maxBuffer: 64 * 1024 * 1024 })
    .stdout as Buffer;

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

/** Something to do while the run is in flight, run by the waiting loop. */
let interrupt: (() => Promise<void>) | null = null;
async function run(taskId: string, agentId: string, during?: (runId: string) => Promise<void>) {
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  const side = during?.(started.id);
  const until = Date.now() + 540_000;
  for (;;) {
    if (interrupt) {
      const f = interrupt;
      interrupt = null;
      await f();
    }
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
/** Data of every tool result of the latest batch, in order. */
function batchData(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i]!.role === 'tool'; i -= 1)
    out.unshift(dataOf(messages[i]!));
  return out;
}

/** The committed state after each successful write or edit, from the run's records. */
async function committedStates(runId: string): Promise<{ seq: number; state: string }[]> {
  const ev = await eventsOf(runId);
  const base = ev.find((e) => e.type === 'WORKSPACE_PREPARED')!.payload.baseSha as string;
  const writes: { path: string; sha256: string }[] = [];
  const out = [{ seq: 0, state: stateOf(base, []) }];
  for (const e of ev)
    if (
      e.type === 'TOOL_SUCCEEDED' &&
      (e.payload.tool === 'workspace_write' || e.payload.tool === 'workspace_edit')
    ) {
      writes.push({ path: e.payload.path as string, sha256: e.payload.sha256 as string });
      out.push({ seq: e.seq, state: stateOf(base, writes) });
    }
  return out;
}

/** A pool client over the HTTPS job protocol at a reported version, on its own fresh disk. */
async function poolClient(token: string, version: string) {
  const url = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  const root = await mkdtemp(path.join(tmpdir(), 'search-pool-'));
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
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    client.stop();
    await running;
    await rm(root, { recursive: true, force: true });
  };
  stops.push(stop);
  return stop;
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

let restartCurrent: () => Promise<void> = async () => undefined;
let tandemToken = '';

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, () => scripted(), { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'workspace-search-tenant');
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
        maxSteps: 45,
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
  const ref = `env:${tenantSecretPrefix(tenant)}WS_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-searcher', null);
  const current = await issuePool('Current pool', 'aicos-private-worker/0.8.0');
  let stopCurrent = await poolClient(current.token, 'aicos-private-worker/0.8.0');
  restartCurrent = async () => {
    await stopCurrent();
    stopCurrent = await poolClient(current.token, 'aicos-private-worker/0.8.0');
  };
  ids.current = await agent('pool-searcher', current.id);
  const older = await issuePool('Older pool', 'aicos-private-worker/0.7.0');
  await poolClient(older.token, 'aicos-private-worker/0.7.0');
  ids.older = await agent('older-pool-searcher', older.id);
  // Two workers of one pool: a 0.7.0 one polling from the start, a 0.8.0 one seen online.
  const tandem = await issuePool('Tandem pool', 'aicos-private-worker/0.8.0');
  tandemToken = tandem.token;
  await poolClient(tandem.token, 'aicos-private-worker/0.7.0');
  ids.tandem = await agent('tandem-pool-searcher', tandem.id);
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

/** The shared script of the hosted and the 0.8.0 pool run; `lose` drops the working copy. */
function fullScript(seen: Record<string, unknown>, lose: () => void) {
  let cursor: string | null = null;
  return sequence([
    () => ({
      toolCalls: [call('workspace_read', { path: 'src/chunky.txt', maxBytes: 64, revision: true })],
    }),
    (m) => ({
      toolCalls: [
        call('workspace_edit', {
          path: 'src/chunky.txt',
          revision: lastData(m).revision,
          oldText: 'PLACEHOLDER',
          newText: SPANNING,
        }),
      ],
    }),
    () => ({ toolCalls: [call('workspace_search', { literal: SPANNING, path: 'src' })] }),
    (m) => {
      seen.span = lastData(m);
      lose();
      return {
        toolCalls: [call('workspace_search', { literal: SPANNING, path: 'src' })],
        delayMs: 1500,
      };
    },
    (m) => {
      seen.spanRecovered = lastData(m);
      return {
        toolCalls: [
          call('workspace_search', { literal: PUNCT, path: 'src' }),
          call('workspace_search', { literal: 'fieldName', path: '.github' }),
          call('workspace_search', { literal: 'fieldName', path: 'assets' }),
          call('workspace_search', { literal: 'never-present-zzz', path: 'budget' }),
        ],
      };
    },
    (m) => {
      seen.searches = batchData(m);
      cursor = (seen.searches as Record<string, unknown>[])[3]!.nextCursor as string;
      return {
        toolCalls: [
          call('workspace_write', { path: 'notes.txt', content: 'x\n' }),
          call('workspace_search', { literal: 'never-present-zzz', path: 'budget', cursor }),
        ],
      };
    },
    (m) => {
      seen.staleCursor = batchData(m)[1];
      return {
        toolCalls: [
          call('workspace_read', { path: 'src/big.txt', maxBytes: 64, revision: true }),
          call('workspace_search', { literal: 'TARGET', path: 'src' }),
        ],
      };
    },
    (m) => {
      const [page, found] = batchData(m) as [Record<string, unknown>, Record<string, unknown>];
      seen.bigPage = page;
      seen.targets = found;
      const middle = (found.matches as { start: number }[])[4]!.start;
      const edit = { path: 'src/big.txt', revision: page.revision, oldText: 'TARGET' };
      return {
        toolCalls: [
          call('workspace_edit', { ...edit, newText: 'CHANGED ✓' }),
          call('workspace_edit', { ...edit, newText: 'CHANGED ✓', start: middle }),
        ],
      };
    },
    (m) => {
      seen.bigEdits = batchData(m);
      return {
        toolCalls: [
          call('workspace_read', { path: 'src/span.txt', maxBytes: 64, revision: true }),
          call('workspace_read', { path: 'src/bom.txt', maxBytes: 64, revision: true }),
          call('workspace_read', { path: 'assets/blob.bin', maxBytes: 64, revision: true }),
        ],
      };
    },
    (m) => {
      const [span, bom, blob] = batchData(m) as Record<string, unknown>[];
      seen.reads = { span, bom, blob };
      return {
        toolCalls: [
          call('workspace_read', {
            path: 'src/span.txt',
            maxBytes: 64,
            revision: true,
            cursor: span!.nextCursor,
          }),
        ],
      };
    },
    (m) => {
      seen.spanNext = lastData(m);
      const { span, bom } = seen.reads as Record<string, Record<string, unknown>>;
      return {
        toolCalls: [
          // A write between the read and the edit: the edit's revision is stale.
          // ADR-0159: a whole-file replacement names the revision it replaces.
          call('workspace_write', {
            path: 'src/span.txt',
            content: SPAN_REWRITTEN,
            revision: fileRevision(SPAN),
          }),
          call('workspace_edit', {
            path: 'src/span.txt',
            revision: span!.revision,
            oldText: 'aaa',
            newText: 'zzz',
          }),
          call('workspace_edit', {
            path: 'src/bom.txt',
            revision: bom!.revision,
            oldText: BOM,
            newText: BOM_EDITED,
          }),
          call('workspace_edit', {
            path: 'assets/blob.bin',
            revision: fileRevision(BLOB),
            oldText: 'fieldName',
            newText: 'x',
          }),
        ],
      };
    },
    (m) => {
      seen.lastEdits = batchData(m);
      return { content: 'Done.' };
    },
  ]);
}

function expectFull(seen: Record<string, unknown>) {
  const span = seen.span as Record<string, unknown>;
  // Found in the file written earlier in the run, across the chunk boundary, once.
  expect(span).toMatchObject({ path: 'src', exhaustive: true, nextCursor: null });
  expect(span.matches).toEqual([
    { path: 'src/chunky.txt', start: 65_531, excerpt: expect.stringContaining(SPANNING) },
  ]);
  // Identical after the working copy was lost and rebuilt from the run's records.
  expect(seen.spanRecovered).toEqual(span);
  const [punct, blocked, binary, budget] = seen.searches as Record<string, unknown>[];
  expect(punct).toMatchObject({
    exhaustive: true,
    matches: [{ path: 'src/errors.js', start: 16, excerpt: ERRORS.trimEnd() }],
  });
  expect(String(blocked!.message)).toMatch(/is not allowed/);
  expect(binary).toMatchObject({ matches: [], binaryFiles: 1, exhaustive: true });
  expect(budget).toMatchObject({ matches: [], exhaustive: false, bytesScanned: SEARCH_SCAN_BYTES });
  expect(budget!.nextCursor).toMatch(/^ws1:/);
  expect(String((seen.staleCursor as Record<string, unknown>).message)).toMatch(
    /working copy changed since this search began/,
  );
  // One 64-byte page names the whole file's revision.
  expect(seen.bigPage).toMatchObject({
    start: 0,
    end: 64,
    size: bigBytes.length,
    complete: false,
    revision: fileRevision(bigBytes),
  });
  expect((seen.targets as { matches: { start: number }[] }).matches.map((x) => x.start)).toEqual(
    targets,
  );
  const [ambiguous, edited] = seen.bigEdits as Record<string, unknown>[];
  expect(String(ambiguous!.message)).toMatch(/^oldText occurs more than 5 times/);
  expect(edited).toEqual({
    edited: 'src/big.txt',
    sha256: fileRevision(BIG_EDITED),
    bytes: BIG_EDITED.length,
  });
  const reads = seen.reads as Record<string, Record<string, unknown>>;
  expect(reads.span).toMatchObject({
    content: 'a'.repeat(62),
    end: 62,
    revision: fileRevision(SPAN),
  });
  expect(reads.bom).toMatchObject({
    content: BOM,
    start: 0,
    end: 3,
    size: 3,
    complete: true,
    revision: fileRevision(Buffer.from([0xef, 0xbb, 0xbf])),
  });
  expect(String(reads.blob!.message)).toMatch(/not UTF-8 text/);
  expect(seen.spanNext).toMatchObject({
    start: 62,
    content: SPAN.slice(62),
    complete: true,
    revision: fileRevision(SPAN),
  });
  const [, stale, bom, blob] = seen.lastEdits as Record<string, unknown>[];
  expect(String(stale!.message)).toMatch(/^the file changed since revision/);
  expect(bom).toMatchObject({ edited: 'src/bom.txt', sha256: fileRevision(BOM_EDITED) });
  expect(String(blob!.message)).toMatch(/not UTF-8 text/);
}

/** Refused calls wrote nothing; the publication holds exactly the intended bytes. */
async function expectPublished(runId: string, s: RepoStandIn) {
  const ev = await eventsOf(runId);
  const failed = ev.filter((e) => e.type === 'TOOL_FAILED');
  expect(failed.map((e) => [e.payload.tool, e.payload.refusal])).toEqual([
    ['workspace_search', 'path_refused'],
    ['workspace_search', 'stale_cursor'],
    ['workspace_edit', 'ambiguous_text'],
    ['workspace_read', 'invalid_input'],
    ['workspace_edit', 'stale_revision'],
    ['workspace_edit', 'invalid_input'],
  ]);
  // A refused call never moves the committed state.
  const states = await committedStates(runId);
  for (const f of failed) {
    const at = states.filter((x) => x.seq < f.seq).at(-1)!.state;
    const through = states.filter((x) => x.seq <= f.seq + 1).at(-1)!.state;
    expect(through).toBe(at);
  }
  expect(
    ev
      .filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_edit')
      .map((e) => e.payload.path),
  ).toEqual(['src/chunky.txt', 'src/big.txt', 'src/bom.txt']);
  // Searches are recorded without their literal or excerpts.
  const searched = ev.filter(
    (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_search',
  );
  expect(searched.length).toBe(6);
  for (const e of searched) {
    expect(JSON.stringify(e.payload)).not.toContain('never-present-zzz');
    expect(e.payload.literalSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
  }
  expect(s.pulls).toHaveLength(1);
  const head = s.pulls[0]!.headSha;
  expect(bytesAt(s, head, 'src/big.txt').equals(BIG_EDITED)).toBe(true);
  expect(bytesAt(s, head, 'src/bom.txt').equals(Buffer.from(BOM_EDITED, 'utf8'))).toBe(true);
  expect(bytesAt(s, head, 'src/span.txt').equals(Buffer.from(SPAN_REWRITTEN, 'utf8'))).toBe(true);
  expect(bytesAt(s, head, 'src/chunky.txt').equals(Buffer.from(CHUNKY_EDITED, 'utf8'))).toBe(true);
  expect(bytesAt(s, head, 'assets/blob.bin').equals(Buffer.from(BLOB, 'utf8'))).toBe(true);
}

describe.skipIf(!dockerUp)('workspace search and page revision (ADR-0151)', () => {
  it('hosted: search, a lost working copy, one page with its revision, exact edits, refusals; the exact bytes publish', async () => {
    const { id, s } = await repository('search-hosted');
    const seen: Record<string, unknown> = {};
    let current = '';
    script = fullScript(seen, () => {
      // The working copy is lost between two calls; the next call rebuilds it from the records.
      const dir = workspaceDir(current);
      rmSync(dir, { recursive: true, force: true });
      rmSync(`${dir}.state.json`, { force: true });
    });
    const r = await run(await codingTask(id, 'Hosted search'), ids.hosted!, async (runId) => {
      current = runId;
    });
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expectFull(seen);
    const ev = await eventsOf(r.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload).toMatchObject({
      // ADR-0156: the hosted worker also lists a directory's immediate entries.
      // ADR-0164: and deletes a file from the revision read.
      offeredTools: [
        'workspace_edit',
        'workspace_search',
        'workspace_children',
        'workspace_delete',
      ],
      // ADR-0159: and checks a whole-file write's precondition.
      offeredFeatures: ['read_revision', 'write_precondition'],
    });
    await expectPublished(r.id, s);
  }, 600_000);

  it('a 0.8.0 private worker: the same, across a worker restart on a fresh disk', async () => {
    const { id, s } = await repository('search-pool');
    const seen: Record<string, unknown> = {};
    script = fullScript(seen, () => {
      interrupt = restartCurrent;
    });
    const r = await run(await codingTask(id, 'Pool search'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expectFull(seen);
    const ev = await eventsOf(r.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload).toMatchObject({
      offeredTools: ['workspace_edit', 'workspace_search'],
      offeredFeatures: ['read_revision'],
    });
    const jobs = await q<{ operation: string; needs: string[]; input: Record<string, unknown> }>(
      `SELECT operation, needs, input FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool' ORDER BY created_at`,
      [r.id],
    );
    const searches = jobs.filter((j) => j.input.name === 'workspace_search');
    // span, span lost + rebuilt with it, punctuation, binary, budget, TARGET (the blocked path
    // and the stale cursor are refused on the platform, before any job).
    expect(searches.length).toBe(7);
    expect(searches.every((j) => j.operation === 'workspace_search')).toBe(true);
    expect(searches.every((j) => j.needs.includes('workspace_search'))).toBe(true);
    // The search after the restart was rebuilt and run on the same worker (ADR-0132).
    expect(searches.some((j) => j.input.recovery !== undefined)).toBe(true);
    const revisionReads = jobs.filter((j) => j.input.readRevision === true);
    expect(revisionReads.length).toBe(6);
    expect(revisionReads.every((j) => j.needs.includes('read_revision'))).toBe(true);
    await expectPublished(r.id, s);
  }, 600_000);

  it('a 0.7.0 private worker: neither the search nor the page revision is offered, and calls to them make no job', async () => {
    const { id, s } = await repository('search-older');
    const seen: Record<string, unknown> = {};
    script = sequence([
      (m) => {
        seen.prompt = m[0]!.content;
        return {
          toolCalls: [
            call('workspace_search', { literal: 'TARGET' }),
            call('workspace_read', { path: 'src/big.txt', maxBytes: 64, revision: true }),
            call('workspace_read', { path: 'src/big.txt', maxBytes: 64 }),
          ],
        };
      },
      (m) => {
        seen.batch = batchData(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Older pool search'), ids.older!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.prompt).toContain('workspace_edit');
    expect(seen.prompt).not.toContain('workspace_search');
    const [search, revision, page] = seen.batch as Record<string, unknown>[];
    expect(String(search!.refused)).toMatch(
      /^Refused: tool "workspace_search" is not offered on this run: no worker of its private pool that implements it \(aicos-private-worker\/0\.8\.0 or later\)/,
    );
    expect(String(revision!.message)).toMatch(/^revision with a page is not offered on this run/);
    expect(page).toMatchObject({ start: 0, end: 64, complete: false });
    expect(page!.revision).toBeUndefined();
    const ev = await eventsOf(r.id);
    const started = ev.find((e) => e.type === 'RUN_STARTED')!.payload;
    expect(started.offeredTools).toEqual(['workspace_edit']);
    expect(started.offeredFeatures).toBeUndefined();
    const models = await q<{ input: { tools: { name: string; parameters: unknown }[] } }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND kind = 'model_step'`,
      [r.id],
    );
    expect(models.length).toBeGreaterThan(0);
    for (const j of models) {
      expect(j.input.tools.map((t) => t.name)).not.toContain('workspace_search');
      expect(JSON.stringify(j.input.tools.find((t) => t.name === 'workspace_read'))).not.toContain(
        '"revision"',
      );
    }
    const jobs = await q<{ input: Record<string, unknown> }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool'`,
      [r.id],
    );
    expect(jobs).toHaveLength(1); // only the plain page
    expect(jobs[0]!.input.readRevision).toBeUndefined();
    expect((await committedStates(r.id)).length).toBe(1);
    expect(s.pulls).toHaveLength(0);
  }, 300_000);

  it('a pool with an old and a new worker: the old one is never given the search job and spends no attempt on it', async () => {
    const { id } = await repository('search-tandem');
    const seen: Record<string, unknown> = {};
    script = sequence([
      () => ({ toolCalls: [call('workspace_search', { literal: PUNCT, path: 'src' })] }),
      (m) => {
        seen.search = lastData(m);
        return { content: 'Done.' };
      },
    ]);
    // The new worker's release is seen online when the run starts (it decides what is offered).
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'aicos-private-worker/0.8.0' })
      .set('Authorization', `Bearer ${tandemToken}`)
      .expect(200);
    let passedOver: { attempts: number; passed_over_version: string | null } | null = null;
    const r = await run(await codingTask(id, 'Tandem search'), ids.tandem!, async (runId) => {
      // Wait until the old worker has passed the search job over, then start the new one.
      const until = Date.now() + 120_000;
      for (;;) {
        const rows = await q<{
          status: string;
          attempts: number;
          passed_over_version: string | null;
        }>(
          `SELECT status, attempts, passed_over_version FROM pool_jobs
            WHERE run_id = $1 AND operation = 'workspace_search'`,
          [runId],
        );
        if (rows[0]?.passed_over_version) {
          passedOver = rows[0];
          break;
        }
        if (Date.now() > until) throw new Error('the search job was never passed over');
        await new Promise((res) => setTimeout(res, 200));
      }
      await poolClient(tandemToken, 'aicos-private-worker/0.8.0');
    });
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(passedOver).toMatchObject({
      status: 'queued',
      attempts: 0,
      passed_over_version: 'aicos-private-worker/0.7.0',
    });
    // Taken by the new worker only (its fresh disk rebuilds the copy in a recovery job): every
    // search job was leased exactly once.
    const done = await q<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM pool_jobs WHERE run_id = $1 AND operation = 'workspace_search'`,
      [r.id],
    );
    expect(done.length).toBeGreaterThanOrEqual(1);
    expect(done.every((j) => j.status === 'completed' && j.attempts === 1)).toBe(true);
    expect(seen.search).toMatchObject({
      exhaustive: true,
      matches: [{ path: 'src/errors.js', start: 16 }],
    });
  }, 300_000);
});
