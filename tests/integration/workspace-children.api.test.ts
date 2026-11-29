import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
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
import { LIST_SCAN_LIMIT } from '../../apps/worker/src/workspace.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0156 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol and the real Docker sandbox:
 *
 * 1. Hosted and on a 0.9.0 private worker, in a real repository above the recursive ceiling
 *    (50,001 files): a search and a listing of the root are refused; the root's immediate
 *    entries name the subtrees; a wide directory pages, and a write between pages invalidates
 *    the continuation; the subtree holding the literal is found and searched. Listings are
 *    recorded by their counts only.
 * 2. A 0.8.0 private worker: the listing is not offered (the run keeps the offers recorded when
 *    it started) and a call makes no job. A pool where an old and a new worker poll: the old one
 *    is never given the listing job and consumes no attempt.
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
const taskQueue = `workspace-children-${randomUUID()}`;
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
const LITERAL = 'invoice.total must be positive';
const TEST_FILE = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'base'));",
  '',
].join('\n');
const SMALL_REPO: Record<string, string> = {
  'README.md': '# Big repository\n',
  'src/value.mjs': "export const v = 'base';\n",
  'src/billing/invoice.ts': `throw new Error('${LITERAL}');\n`,
  'test/value.test.mjs': TEST_FILE,
  '.github/workflows/ci.yml': 'name: ci\n',
};
/** 600 entries in one directory: every 10th a directory (holding one file). */
const WIDE_NAMES = Array.from({ length: 600 }, (_, i) => `e${String(i).padStart(5, '0')}`);
const BIG_REPO: Record<string, string> = { ...SMALL_REPO };
for (const [i, n] of WIDE_NAMES.entries())
  BIG_REPO[i % 10 === 0 ? `wide/${n}/inner.txt` : `wide/${n}`] = 'wide\n';
for (let i = 0; i <= LIST_SCAN_LIMIT; i += 1)
  BIG_REPO[`vendor/generated/chunk-${String(Math.floor(i / 1000)).padStart(3, '0')}/f${i}.txt`] =
    'generated\n';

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

/** A pool client over the HTTPS job protocol at a reported version, on its own fresh disk. */
async function poolClient(token: string, version: string) {
  const url = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  const root = await mkdtemp(path.join(tmpdir(), 'children-pool-'));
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

let tandemToken = '';

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, () => scripted(), { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'workspace-children-tenant');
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
  const ref = `env:${tenantSecretPrefix(tenant)}WC_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-browser', null);
  const current = await issuePool('Current pool', 'aicos-private-worker/0.9.0');
  await poolClient(current.token, 'aicos-private-worker/0.9.0');
  ids.current = await agent('pool-browser', current.id);
  const older = await issuePool('Older pool', 'aicos-private-worker/0.8.0');
  await poolClient(older.token, 'aicos-private-worker/0.8.0');
  ids.older = await agent('older-pool-browser', older.id);
  // Two workers of one pool: a 0.8.0 one polling from the start, a 0.9.0 one seen online.
  const tandem = await issuePool('Tandem pool', 'aicos-private-worker/0.9.0');
  tandemToken = tandem.token;
  await poolClient(tandem.token, 'aicos-private-worker/0.8.0');
  ids.tandem = await agent('tandem-pool-browser', tandem.id);
}, 300_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

/**
 * The shared script of the hosted and the 0.9.0 pool run: the root is too large to list or
 * search; its immediate entries name the subtree; a wide directory pages; a write between
 * pages invalidates the continuation; the chosen subtree is searched.
 */
function browseScript(seen: Record<string, unknown>) {
  let cursor: string | null = null;
  return sequence([
    (m) => {
      seen.prompt = m[0]!.content;
      return {
        toolCalls: [
          call('workspace_search', { literal: LITERAL }),
          call('workspace_list', {}),
          call('workspace_children', {}),
        ],
      };
    },
    (m) => {
      seen.root = batchData(m);
      return { toolCalls: [call('workspace_children', { path: 'wide' })] };
    },
    (m) => {
      seen.wide1 = lastData(m);
      cursor = (seen.wide1 as { nextCursor: string }).nextCursor;
      return {
        toolCalls: [
          call('workspace_write', { path: 'src/added.ts', content: 'export const added = 1;\n' }),
          call('workspace_children', { path: 'wide', cursor }),
        ],
      };
    },
    (m) => {
      seen.stale = batchData(m)[1];
      return { toolCalls: [call('workspace_children', { path: 'wide' })] };
    },
    (m) => {
      seen.wideAgain = lastData(m);
      cursor = (seen.wideAgain as { nextCursor: string }).nextCursor;
      return { toolCalls: [call('workspace_children', { path: 'wide', cursor })] };
    },
    (m) => {
      seen.wide2 = lastData(m);
      return {
        toolCalls: [
          call('workspace_children', { path: 'src' }),
          call('workspace_children', { path: '.github' }),
          call('workspace_children', { path: 'README.md' }),
        ],
      };
    },
    (m) => {
      seen.src = batchData(m);
      const dir = (seen.src as { entries: { name: string; type: string }[] }[])[0]!.entries.find(
        (e) => e.type === 'directory',
      )!.name;
      return { toolCalls: [call('workspace_search', { literal: LITERAL, path: `src/${dir}` })] };
    },
    (m) => {
      seen.found = lastData(m);
      return { content: 'Found it.' };
    },
  ]);
}

function expectBrowsed(seen: Record<string, unknown>) {
  expect(seen.prompt).toContain('workspace_children');
  const [search, list, root] = seen.root as Record<string, unknown>[];
  expect(String(search!.message)).toMatch(/the working copy holds more than 50000 files/);
  expect(String(list!.message)).toMatch(/the working copy holds more than 50000 files/);
  expect(root).toEqual({
    path: '.',
    entries: [
      { name: 'README.md', type: 'file' },
      { name: 'src', type: 'directory' },
      { name: 'test', type: 'directory' },
      { name: 'vendor', type: 'directory' },
      { name: 'wide', type: 'directory' },
    ],
    complete: true,
    nextCursor: null,
  });
  const wide1 = seen.wide1 as { entries: { name: string }[]; complete: boolean };
  expect(wide1.entries).toHaveLength(500);
  expect(wide1.complete).toBe(false);
  expect(String((seen.stale as Record<string, unknown>).message)).toMatch(
    /the working copy changed since this listing began/,
  );
  const again = seen.wideAgain as { entries: { name: string }[] };
  expect(again.entries).toEqual(wide1.entries);
  const wide2 = seen.wide2 as { entries: { name: string }[]; complete: boolean };
  expect(wide2.complete).toBe(true);
  expect([...again.entries, ...wide2.entries].map((e) => e.name)).toEqual(WIDE_NAMES);
  const [src, github, notDir] = seen.src as Record<string, unknown>[];
  expect(src).toEqual({
    path: 'src',
    entries: [
      { name: 'added.ts', type: 'file' },
      { name: 'billing', type: 'directory' },
      { name: 'value.mjs', type: 'file' },
    ],
    complete: true,
    nextCursor: null,
  });
  expect(String(github!.message)).toMatch(/is not allowed/);
  expect(String(notDir!.message)).toMatch(/README.md is not a directory/);
  expect(seen.found).toMatchObject({
    path: 'src/billing',
    exhaustive: true,
    matches: [{ path: 'src/billing/invoice.ts', start: 17 }],
  });
}

async function expectRecorded(runId: string, hosted = false) {
  const ev = await eventsOf(runId);
  expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload).toMatchObject({
    // ADR-0164: the hosted worker also offers the deletion (a 0.9.0 worker does not).
    offeredTools: [
      'workspace_edit',
      'workspace_search',
      'workspace_children',
      ...(hosted ? ['workspace_delete'] : []),
    ],
  });
  const failed = ev.filter((e) => e.type === 'TOOL_FAILED');
  expect(failed.map((e) => [e.payload.tool, e.payload.refusal])).toEqual([
    ['workspace_search', 'size_limit'],
    ['workspace_list', 'size_limit'],
    ['workspace_children', 'stale_cursor'],
    ['workspace_children', 'path_refused'],
    ['workspace_children', 'invalid_input'],
  ]);
  // Listings are recorded by their counts, never the names.
  const listed = ev.filter(
    (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_children',
  );
  expect(listed.map((e) => [e.payload.path, e.payload.entries, e.payload.complete])).toEqual([
    ['.', 5, true],
    ['wide', 500, false],
    ['wide', 500, false],
    ['wide', WIDE_NAMES.length - 500, true],
    ['src', 3, true],
  ]);
  for (const e of listed) expect(JSON.stringify(e.payload)).not.toContain('invoice');
}

describe.skipIf(!dockerUp)("a directory's immediate entries (ADR-0156)", () => {
  it('hosted: a repository above the recursive ceiling is browsed to the subtree that holds the literal', async () => {
    const { id } = await repository('children-hosted', BIG_REPO);
    const seen: Record<string, unknown> = {};
    script = browseScript(seen);
    const r = await run(await codingTask(id, 'Hosted browse'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expectBrowsed(seen);
    await expectRecorded(r.id, true);
  }, 600_000);

  it('a 0.9.0 private worker: the same, each listing one checked pool job', async () => {
    const { id } = await repository('children-pool', BIG_REPO);
    const seen: Record<string, unknown> = {};
    script = browseScript(seen);
    const r = await run(await codingTask(id, 'Pool browse'), ids.current!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expectBrowsed(seen);
    await expectRecorded(r.id);
    const jobs = await q<{ operation: string; needs: string[]; input: Record<string, unknown> }>(
      `SELECT operation, needs, input FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool' ORDER BY created_at`,
      [r.id],
    );
    const listings = jobs.filter((j) => j.input.name === 'workspace_children');
    // root, wide, wide again, wide page 2, src, README.md (the stale cursor and the blocked
    // path are refused on the platform, before any job).
    expect(listings.length).toBe(6);
    expect(listings.every((j) => j.operation === 'workspace_children')).toBe(true);
    expect(listings.every((j) => j.needs.includes('workspace_children'))).toBe(true);
  }, 600_000);

  it('a 0.8.0 private worker: not offered, and a call makes no job; the run keeps its recorded offers', async () => {
    const { id } = await repository('children-older', SMALL_REPO);
    const seen: Record<string, unknown> = {};
    script = sequence([
      (m) => {
        seen.prompt = m[0]!.content;
        return {
          toolCalls: [
            call('workspace_children', {}),
            call('workspace_search', { literal: LITERAL, path: 'src' }),
          ],
        };
      },
      (m) => {
        seen.batch = batchData(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Older pool browse'), ids.older!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.prompt).toContain('workspace_search');
    expect(seen.prompt).not.toContain('workspace_children');
    const [children, search] = seen.batch as Record<string, unknown>[];
    expect(String(children!.refused)).toMatch(
      /^Refused: tool "workspace_children" is not offered on this run: no worker of its private pool that implements it \(aicos-private-worker\/0\.9\.0 or later\)/,
    );
    expect(search).toMatchObject({ matches: [{ path: 'src/billing/invoice.ts' }] });
    const ev = await eventsOf(r.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload.offeredTools).toEqual([
      'workspace_edit',
      'workspace_search',
    ]);
    const models = await q<{ input: { tools: { name: string }[] } }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND kind = 'model_step'`,
      [r.id],
    );
    expect(models.length).toBeGreaterThan(0);
    for (const j of models)
      expect(j.input.tools.map((t) => t.name)).not.toContain('workspace_children');
    expect(
      await q(`SELECT 1 FROM pool_jobs WHERE run_id = $1 AND operation = 'workspace_children'`, [
        r.id,
      ]),
    ).toHaveLength(0);
  }, 300_000);

  it('a pool with an old and a new worker: the old one is never given the listing and spends no attempt on it', async () => {
    const { id } = await repository('children-tandem', SMALL_REPO);
    const seen: Record<string, unknown> = {};
    script = sequence([
      () => ({ toolCalls: [call('workspace_children', { path: 'src' })] }),
      (m) => {
        seen.children = lastData(m);
        return { content: 'Done.' };
      },
    ]);
    await api.anon
      .post('/v1/worker-pools/heartbeat', { version: 'aicos-private-worker/0.9.0' })
      .set('Authorization', `Bearer ${tandemToken}`)
      .expect(200);
    let passedOver: { attempts: number; passed_over_version: string | null } | null = null;
    const r = await run(await codingTask(id, 'Tandem browse'), ids.tandem!, async (runId) => {
      const until = Date.now() + 120_000;
      for (;;) {
        const rows = await q<{
          status: string;
          attempts: number;
          passed_over_version: string | null;
        }>(
          `SELECT status, attempts, passed_over_version FROM pool_jobs
            WHERE run_id = $1 AND operation = 'workspace_children'`,
          [runId],
        );
        if (rows[0]?.passed_over_version) {
          passedOver = rows[0];
          break;
        }
        if (Date.now() > until) throw new Error('the listing job was never passed over');
        await new Promise((res) => setTimeout(res, 200));
      }
      await poolClient(tandemToken, 'aicos-private-worker/0.9.0');
    });
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(passedOver).toMatchObject({
      status: 'queued',
      attempts: 0,
      passed_over_version: 'aicos-private-worker/0.8.0',
    });
    const done = await q<{ status: string; attempts: number }>(
      `SELECT status, attempts FROM pool_jobs WHERE run_id = $1 AND operation = 'workspace_children'`,
      [r.id],
    );
    expect(done.length).toBeGreaterThanOrEqual(1);
    expect(done.every((j) => j.status === 'completed' && j.attempts === 1)).toBe(true);
    expect(seen.children).toMatchObject({
      path: 'src',
      entries: [
        { name: 'billing', type: 'directory' },
        { name: 'value.mjs', type: 'file' },
      ],
      complete: true,
    });
  }, 300_000);
});
