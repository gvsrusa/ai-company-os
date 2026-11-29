import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities, PoolJobError } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { firstIssue, PoolWorkspaceToolInput } from '../../apps/worker/src/pool-contract.js';
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import type { AddressInfo } from 'node:net';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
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
 * ADR-0136 on both execution paths (the platform worker and in-process private pools over the
 * HTTPS job protocol), with real PostgreSQL, Keycloak tokens, Temporal, git fixtures and the real
 * Docker sandbox:
 *
 * 1. A file larger than the whole-file limit is read page by page (bounded disk read, bounded
 *    encoded response, whole characters only) and reconstructed exactly; continuations are bound
 *    to run, path, committed state and position; empty and binary files are told apart.
 * 2. A private run is told, while it still has a turn, that a write would make its publication
 *    (or the rebuild of its working copy) exceed the pool job limit; the refused write never
 *    reaches the pool, and a smaller one publishes exactly the verified files.
 */
/**
 * The write-time limit in this suite. Every write's content is also in the conversation each
 * pool model step carries, so with the real 1 MB the model-step job would reach the limit before
 * the publication does; a smaller limit exercises the publication and rebuild checks themselves.
 */
const LIMIT = 300_000;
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
const taskQueue = `bounded-read-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
/** The scripted model: `hook` runs first (it may change the worker host's disk), then `script`. */
let hook: (step: number, messages: ChatMessage[]) => Promise<void> = async () => undefined;
let script: (step: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
class HookedModel extends ScriptedModel {
  override async chat(req: ModelRequest): Promise<ModelResponse> {
    await hook(req.messages.filter((m) => m.role === 'assistant').length, req.messages);
    return super.chat(req);
  }
}
const modelFor = () =>
  new HookedModel((_s, messages) =>
    script(messages.filter((m) => m.role === 'assistant').length, messages),
  );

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

const VALUE_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { v } from '../src/value.mjs';",
  "test('value', () => assert.equal(v, 'final'));",
  '',
].join('\n');
const BASE_FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': VALUE_TEST,
  'README.md': 'fixture\n',
};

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

let currentTask = '';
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

async function run(taskId: string, agentId: string) {
  currentTask = taskId;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      240_000,
    ),
  );
}
/** The working copy directory of the run in progress (same host for the platform and pools). */
async function liveDir(): Promise<string> {
  const [r] = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [
    currentTask,
  ]);
  return workspaceDir(r!.id);
}
/** The content of the last tool result the model saw, parsed from its untrusted-data wrapper. */
function lastTool(messages: ChatMessage[]): Record<string, unknown> {
  const m = [...messages].reverse().find((x) => x.role === 'tool')!;
  const json = m.content.split('\n')[1]!;
  return JSON.parse(json) as Record<string, unknown>;
}

/** A pool over the HTTPS job protocol, optionally with its workspace tool replaced. */
async function pool(
  name: string,
  wrap?: (real: (raw: unknown) => Promise<unknown>) => (raw: unknown) => Promise<unknown>,
): Promise<string> {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: 'test-pool/1' })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  const acts = createPoolActivities({
    tenantId: tenant,
    modelFor: () => modelFor(),
    log: pino({ level: 'silent' }),
    repoFor,
    testRunners: ['node_test'],
  });
  const activities = wrap
    ? { ...acts, poolWorkspaceTool: wrap(acts.poolWorkspaceTool) as typeof acts.poolWorkspaceTool }
    : acts;
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: issued.token!,
    version: 'test-pool/1',
    activities,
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
  worker = await startTestWorker(db, taskQueue, modelFor, { repoFor, poolWriteLimitBytes: LIMIT });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'bounded-read-tenant');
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
        maxSteps: 26,
        maxToolCalls: 24,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}BR_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-engineer', null);
  ids.pooled = await agent('pool-engineer', await pool('Pool'));
  // A pool released before ADR-0136 that reports an unrecognized version (so the lease cannot
  // judge it): its strict input refuses the page request.
  ids.olderRead = await agent(
    'older-read',
    await pool('Older read pool', (real) => async (raw) => {
      const r = PoolWorkspaceToolInput.omit({ readWindow: true }).strict().safeParse(raw);
      if (!r.success)
        throw new PoolJobError(
          'PoolInputInvalid',
          `invalid pool job input: ${firstIssue(r.error)}`,
        );
      return real(raw);
    }),
  );
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

const pageText = (m: Record<string, unknown>) => m as unknown as ReadPage;
interface ReadPage {
  path: string;
  content: string;
  start: number;
  end: number;
  size: number;
  complete: boolean;
  nextCursor: string | null;
}

// About 250 KB on one very long line, with 2-, 3- and 4-byte characters crossing page boundaries.
// The 30-byte prefix puts the first 64 KiB boundary inside a 4-byte character.
const BIG = 'x'.repeat(30) + ('b'.repeat(97) + 'é€😀').repeat(2400);
const READ_FILES = {
  ...BASE_FILES,
  'docs/small.md': 'small file\n',
  'src/big.txt': BIG,
  'src/empty.txt': '',
  'src/exact.txt': 'q'.repeat(4096),
};

describe('bounded workspace_read (ADR-0136)', () => {
  for (const mode of ['hosted', 'pooled'] as const) {
    it(`${mode}: a file over the whole-file limit is reconstructed exactly page by page; empty, exact-size, small, binary-free; stale, foreign, symlink and metadata reads refused`, async () => {
      const { id } = await repository(`read-${mode}`, READ_FILES);
      const pages: ReadPage[] = [];
      const seen: Record<string, unknown>[] = [];
      let phase = 'small';
      let firstCursor = '';
      hook = async (step) => {
        if (step === 1) await symlink('../README.md', path.join(await liveDir(), 'src/link.txt'));
      };
      script = (_step, messages) => {
        if (phase !== 'small' && phase !== 'pages') seen.push(lastTool(messages));
        switch (phase) {
          case 'small':
            phase = 'pages';
            return { toolCalls: [call('workspace_read', { path: 'docs/small.md' })] };
          case 'pages': {
            const last = lastTool(messages);
            if ('start' in last) {
              pages.push(pageText(last));
              if (last.complete === false)
                return {
                  toolCalls: [
                    call('workspace_read', {
                      path: 'src/big.txt',
                      cursor: last.nextCursor,
                      maxBytes: 65_536,
                    }),
                  ],
                };
              firstCursor = pages[0]!.nextCursor!;
              phase = 'empty';
              return {
                toolCalls: [call('workspace_read', { path: 'src/empty.txt', maxBytes: 64 })],
              };
            }
            seen.push(last); // the small whole-file read
            return {
              toolCalls: [call('workspace_read', { path: 'src/big.txt', maxBytes: 65_536 })],
            };
          }
          case 'empty':
            phase = 'exact';
            return {
              toolCalls: [call('workspace_read', { path: 'src/exact.txt', maxBytes: 4096 })],
            };
          case 'exact':
            phase = 'whole';
            return { toolCalls: [call('workspace_read', { path: 'src/big.txt' })] };
          case 'whole':
            phase = 'write';
            return { toolCalls: [call('workspace_write', { path: 'NOTES.md', content: 'n\n' })] };
          case 'write':
            phase = 'stale';
            return {
              toolCalls: [call('workspace_read', { path: 'src/big.txt', cursor: firstCursor })],
            };
          case 'stale':
            phase = 'other';
            return {
              toolCalls: [call('workspace_read', { path: 'src/exact.txt', cursor: firstCursor })],
            };
          case 'other':
            phase = 'meta';
            return { toolCalls: [call('workspace_read', { path: '.git/config', maxBytes: 64 })] };
          case 'meta':
            phase = 'link';
            return { toolCalls: [call('workspace_read', { path: 'src/link.txt', maxBytes: 64 })] };
          default:
            return { content: 'Read.' };
        }
      };
      const r = await run(await codingTask(id, `Read ${mode}`), ids[mode]!);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      // The original whole-file call is unchanged; ADR-0147: where the run offers the edit
      // (the platform worker; this pool's version is unrecognized), it names the revision.
      expect(seen[0]).toEqual({
        path: 'docs/small.md',
        content: 'small file\n',
        ...(mode === 'hosted' ? { revision: fileRevision('small file\n') } : {}),
      });
      // Exact reconstruction, contiguous ranges, bounded pages.
      expect(pages.map((x) => x.content).join('')).toBe(BIG);
      const size = Buffer.byteLength(BIG);
      expect(size).toBeGreaterThan(200_000);
      expect(pages).toHaveLength(Math.ceil(size / 65_536));
      let at = 0;
      for (const pg of pages) {
        expect(pg.path).toBe('src/big.txt');
        expect(pg.start).toBe(at);
        expect(pg.end - pg.start).toBeLessThanOrEqual(65_536);
        expect(Buffer.byteLength(pg.content)).toBe(pg.end - pg.start);
        expect(pg.size).toBe(size);
        at = pg.end;
      }
      expect(pages.at(-1)).toMatchObject({ complete: true, nextCursor: null, end: size });
      // A boundary never splits a character: every page but the last ends short of 65536 here.
      expect(pages.slice(0, -1).some((x) => x.end - x.start < 65_536)).toBe(true);
      const [empty, exact, whole, written, stale, other, meta, link] = seen.slice(1);
      expect(empty).toEqual({
        path: 'src/empty.txt',
        content: '',
        start: 0,
        end: 0,
        size: 0,
        complete: true,
        nextCursor: null,
        ...(mode === 'hosted' ? { revision: fileRevision('') } : {}),
      });
      expect(exact).toMatchObject({ end: 4096, size: 4096, complete: true, nextCursor: null });
      expect(whole!.message).toMatch(/too large to read whole \(\d+ bytes, at most 200000\)/);
      expect(written).toMatchObject({ written: 'NOTES.md' });
      expect(stale!.message).toMatch(/working copy changed since this read began/);
      expect(other!.message).toMatch(/the cursor continues src\/big.txt, not src\/exact.txt/);
      expect(meta!.message).toMatch(/is not allowed/);
      expect(link!.message).toMatch(/symlinks are not followed/);
      // Every page is one tool call within the run's limit.
      expect(r.usage.toolCalls).toBe(1 + pages.length + 8);
      const ev = await eventsOf(r.id);
      const reads = ev.filter(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
      );
      expect(reads.filter((e) => e.payload.start !== undefined)).toHaveLength(pages.length + 2);
      expect(
        ev.filter((e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_read'),
      ).toHaveLength(5);

      // A cursor from another run is refused.
      const errs: Record<string, unknown>[] = [];
      hook = async () => undefined;
      script = (step, messages) => {
        if (step === 0)
          return {
            toolCalls: [call('workspace_read', { path: 'src/big.txt', cursor: firstCursor })],
          };
        errs.push(lastTool(messages));
        return { content: 'Done.' };
      };
      const r2 = await run(await codingTask(id, `Read again ${mode}`), ids[mode]!);
      expect(r2.state, r2.failureReason ?? '').toBe('succeeded');
      expect(errs[0]!.message).toMatch(/the cursor belongs to another run/);
    }, 300_000);
  }

  it('a private worker that does not know bounded reads tells the agent; the run goes on', async () => {
    const { id } = await repository('read-older', READ_FILES);
    const seen: Record<string, unknown>[] = [];
    hook = async () => undefined;
    script = (step, messages) => {
      if (step > 0) seen.push(lastTool(messages));
      if (step === 0)
        return { toolCalls: [call('workspace_read', { path: 'src/big.txt', maxBytes: 1024 })] };
      if (step === 1) return { toolCalls: [call('workspace_read', { path: 'docs/small.md' })] };
      return { content: 'Done.' };
    };
    const r = await run(await codingTask(id, 'Older read'), ids.olderRead!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen[0]!.message).toMatch(
      /older than aicos-private-worker\/0.5.0 and cannot read part of a file/,
    );
    expect(seen[1]).toEqual({ path: 'docs/small.md', content: 'small file\n' });
  }, 300_000);
});

describe.skipIf(!dockerUp)('private publication limit at write time (ADR-0136)', () => {
  const limit = LIMIT;
  const written = (ev: { type: string; payload: Record<string, unknown> }[]) =>
    ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write');
  const writeJobs = async (runId: string) =>
    (
      await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool' AND input->>'name' = 'workspace_write'`,
        [runId],
      )
    )[0]!.n;

  it('pooled: one byte over is refused before the pool, an exact fit publishes the verified files (multibyte and escaped content)', async () => {
    const { id, s } = await repository('limit-fit', BASE_FILES);
    // Multibyte text (2 bytes a character) and heavily escaped text (2 bytes serialized each);
    // a private tool call's arguments are at most 64 KB.
    const contents = Array.from({ length: 4 }, (_, k) =>
      k % 2 === 0 ? 'é'.repeat(30_000) : '"\\\n'.repeat(10_000),
    );
    let measured = 0;
    let fit = 0;
    const seen: Record<string, unknown>[] = [];
    hook = async () => undefined;
    script = (step, messages) => {
      if (step > 0) seen.push(lastTool(messages));
      const w = (p: string, content: string) => ({
        toolCalls: [call('workspace_write', { path: p, content })],
      });
      if (step < 4) return w(`data/f${step}.txt`, contents[step]!);
      if (step === 4) return w('data/last.txt', 'p'.repeat(60_000));
      if (step === 5) {
        measured = Number(/publication (\d+) bytes/.exec(String(seen[4]!.message))![1]);
        fit = 60_000 - (measured - limit);
        return w('data/last.txt', 'p'.repeat(fit + 1));
      }
      if (step === 6) return w('data/last.txt', 'p'.repeat(fit));
      return { content: 'Done.' };
    };
    const r = await run(await codingTask(id, 'Fit'), ids.pooled!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(measured).toBeGreaterThan(limit);
    expect(seen[4]!.message).toMatch(
      new RegExp(
        `publication ${measured} bytes, more than the private worker job limit of ${limit} bytes.*nothing was written`,
      ),
    );
    expect(seen[5]!.message).toContain(`publication ${limit + 1} bytes`);
    expect(seen[6]).toMatchObject({ written: 'data/last.txt' });
    const ev = await eventsOf(r.id);
    // Refusals recorded no success and never reached the pool.
    expect(written(ev)).toHaveLength(5);
    expect(await writeJobs(r.id)).toBe(5);
    // The measurement is exact: the publish job sent is exactly the limit (jsonb reorders keys,
    // which does not change the serialized length).
    const [job] = await q<{ input: unknown }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND kind = 'publish' AND status = 'completed'`,
      [r.id],
    );
    expect(Buffer.byteLength(JSON.stringify(job!.input))).toBe(limit);
    expect(
      ev.filter((e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_write'),
    ).toHaveLength(2);
    // Published: exactly the verified files.
    expect(s.pulls).toHaveLength(1);
    const head = s.pulls[0]!.headSha;
    for (const [k, c] of contents.entries()) expect(s.show(head, `data/f${k}.txt`)).toBe(c.trim());
    expect(s.show(head, 'data/last.txt')).toBe('p'.repeat(fit));
    const opened = ev.filter((e) => e.type === 'PR_OPENED');
    expect(opened).toHaveLength(1);
  }, 300_000);

  it('pooled: repeated overwrites that fit one publication but not a rebuild are refused; the last accepted content publishes', async () => {
    const { id, s } = await repository('limit-history', BASE_FILES);
    const seen: Record<string, unknown>[] = [];
    hook = async () => undefined;
    script = (step, messages) => {
      if (step > 0) seen.push(lastTool(messages));
      if (step < 6)
        return {
          toolCalls: [
            call('workspace_write', {
              path: 'r.txt',
              content: String.fromCharCode(97 + step).repeat(59_000),
            }),
          ],
        };
      return { content: 'Done.' };
    };
    const r = await run(await codingTask(id, 'History'), ids.pooled!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.slice(0, 5).every((x) => x.written === 'r.txt')).toBe(true);
    expect(seen[5]!.message).toMatch(
      new RegExp(
        `recorded write history \\d+ bytes, more than the ${limit}-byte limit for rebuilding the private working copy`,
      ),
    );
    const ev = await eventsOf(r.id);
    expect(written(ev)).toHaveLength(5);
    expect(await writeJobs(r.id)).toBe(5);
    // The publication (one file) was never near the limit: the fifth content publishes.
    expect(s.show(s.pulls[0]!.headSha, 'r.txt')).toBe('e'.repeat(59_000));
  }, 300_000);

  it('hosted: the same overwrites are accepted as before', async () => {
    const { id, s } = await repository('limit-hosted', BASE_FILES);
    const seen: Record<string, unknown>[] = [];
    hook = async () => undefined;
    script = (step, messages) => {
      if (step > 0) seen.push(lastTool(messages));
      if (step < 6)
        return {
          toolCalls: [
            call('workspace_write', {
              path: 'r.txt',
              content: String.fromCharCode(97 + step).repeat(59_000),
              // ADR-0159: a whole-file replacement names the revision it replaces.
              ...(step > 0
                ? { revision: fileRevision(String.fromCharCode(96 + step).repeat(59_000)) }
                : {}),
            }),
          ],
        };
      return { content: 'Done.' };
    };
    const r = await run(await codingTask(id, 'Hosted history'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.every((x) => x.written === 'r.txt')).toBe(true);
    expect(written(await eventsOf(r.id))).toHaveLength(6);
    expect(s.show(s.pulls[0]!.headSha, 'r.txt')).toBe('f'.repeat(59_000));
  }, 300_000);
});
