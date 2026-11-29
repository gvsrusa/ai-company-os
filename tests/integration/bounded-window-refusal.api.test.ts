import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Client, Connection } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import { POOL_JOB_MAX_BYTES } from '@aicos/domain';
import {
  ModelError,
  type ChatMessage,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities, PoolJobError } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0137 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol (at the real 1 MB job limit) and the real Docker sandbox:
 *
 * 1. A long private run (repeated overwrites, paged reads, a fallback route with larger endpoint
 *    metadata, a refused write then a smaller one) keeps every model job within the limit and
 *    the message cap, and publishes exactly the accepted bytes. An irreducibly oversized step
 *    creates no pool job and no model charge.
 * 2. A deterministic workspace refusal repeated in consecutive batches earns one correction and
 *    then ends the run (hosted and private); progress, a changed input or a successful sibling
 *    lets it continue; a transient pool failure never counts.
 * 3. Histories recorded before the change, and the ones recorded here, replay unchanged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let temporal: Client;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `bounded-window-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
const WIDE = 'openai-compatible:wide-endpoint:m';

type Step = Partial<ModelResponse>;
/** The scripted model: one `script` call per answered model call (failed calls never reach it). */
let calls = 0;
let script: (i: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
/** Calls on the primary route of a pool that fail as a transient outage, before the script. */
let failPrimary = 0;
const scripted = () =>
  new ScriptedModel((_s, messages) => {
    const i = calls;
    calls += 1;
    return script(i, messages);
  });
class Outage implements ModelAdapter {
  readonly id = 'outage@1';
  readonly provider = 'test';
  readonly model = 'outage';
  serializeRequest(req: ModelRequest) {
    return JSON.stringify(req.messages.length);
  }
  async chat(): Promise<ModelResponse> {
    throw new ModelError('the provider is briefly unavailable', true, 'not_sent');
  }
}
let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id: `call-${n++}`,
  name,
  arguments: args,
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

const BASE_FILES = {
  'src/value.mjs': "export const v = 'base';\n",
  'test/value.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { v } from '../src/value.mjs';",
    "test('value', () => assert.equal(v, 'base'));",
    '',
  ].join('\n'),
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

async function agent(slug: string, workerPoolId: string | null, routes = ['test:scripted']) {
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
          modelRoutes: routes,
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

async function run(taskId: string, agentId: string) {
  calls = 0;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      540_000,
    ),
  );
}
/** The last tool result the model saw: its raw content and the parsed data. */
function lastTool(messages: ChatMessage[]): { raw: string; data: Record<string, unknown> } {
  const m = [...messages].reverse().find((x) => x.role === 'tool')!;
  return { raw: m.content, data: JSON.parse(m.content.split('\n')[1]!) as Record<string, unknown> };
}
const corrected = (messages: ChatMessage[]) => {
  const last = messages.at(-1)!;
  return last.role === 'user' && last.content.startsWith('[Platform note] Your last');
};

/** A pool over the HTTPS job protocol; `wrap` may replace its workspace tool. */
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
    modelFor: (route) => {
      if (route === 'test:scripted' && failPrimary > 0) {
        failPrimary -= 1;
        return new Outage();
      }
      return scripted();
    },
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

/** Workspace jobs of the flaky pool that fail once, transiently, before their real answer. */
let flakyWrites = 0;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, scripted, { repoFor });
  const tc = await Connection.connect({
    address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
    // A long private run's history carries one bounded (up to 1 MB) model job per step.
    channelArgs: { 'grpc.max_receive_message_length': 128 * 1024 * 1024 },
  });
  temporal = new Client({ connection: tc, namespace: 'aicos' });
  stops.push(() => tc.close());
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'bounded-window-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  await alice
    .post(
      `/v1/companies/${p.company}/model-endpoints`,
      {
        alias: 'wide-endpoint',
        // Larger endpoint metadata than the primary route (which has none).
        baseUrl: `http://127.0.0.1:9/${'v'.repeat(440)}/v1`,
        pricePer1kPromptMicros: 0,
        pricePer1kCompletionMicros: 0,
      },
      h,
    )
    .expect(201);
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
        allowedModelRoutes: ['test:scripted', WIDE],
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
  const ref = `env:${tenantSecretPrefix(tenant)}BW_GH_TOKEN`;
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
  ids.pooled = await agent('pool-engineer', await pool('Pool'), ['test:scripted', WIDE]);
  ids.flaky = await agent(
    'flaky-pool-engineer',
    await pool('Flaky pool', (real) => async (raw) => {
      const input = raw as { name?: string };
      if (input.name === 'workspace_write' && flakyWrites > 0) {
        flakyWrites -= 1;
        throw new PoolJobError('ProviderError', 'the pool lost its connection briefly', true);
      }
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

const modelJobs = (runId: string) =>
  q<{ seq: number; input: { route: string; endpoint: unknown; messages: ChatMessage[] } }>(
    `SELECT seq, input FROM pool_jobs WHERE run_id = $1 AND kind = 'model_step' ORDER BY created_at`,
    [runId],
  );
const reservations = async (runId: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM model_spend_reservations WHERE run_id = $1',
      [runId],
    )
  )[0]!.n;

describe.skipIf(!dockerUp)('bounded private model conversation (ADR-0137)', () => {
  it('pooled at the real 1 MB limit: overwrites, paged reads, a wider fallback, a refused then smaller write; every job fits and the accepted bytes publish', async () => {
    // A 4-page file: multibyte and escaped text (a page is at most 64 KiB).
    const big = ('é€😀' + '"\\\n'.repeat(4) + 'z'.repeat(40)).repeat(3_600);
    const { id, s } = await repository('window-long', { ...BASE_FILES, 'src/big.txt': big });
    // ~60 KB serialized each (the private tool-call argument limit is 64 KB): multibyte, escaped.
    const content = (k: number) =>
      `${k}:${'é'.repeat(15_000)}${'"\\\n'.repeat(5_000)}${'😀'.repeat(200)}END${k}`;
    let k = 0;
    let accepted = '';
    let refusedOnce = '';
    let phase: 'write' | 'read' | 'refused' | 'smaller' | 'done' = 'write';
    let reads = 0;
    let cursor: string | null = null;
    let sentToModel = 0;
    let shortenedSeen = false;
    const seen: { refused?: string; correction?: boolean; smaller?: unknown } = {};
    script = (_i, messages) => {
      const text = JSON.stringify(messages);
      sentToModel = Math.max(sentToModel, Buffer.byteLength(text));
      if (text.includes('left out of this earlier call by the platform')) shortenedSeen = true;
      const last = messages.some((m) => m.role === 'tool') ? lastTool(messages) : null;
      if (phase === 'write' && last && 'written' in last.data && k > 0) accepted = content(k - 1);
      if (phase === 'write' && last && 'message' in last.data && k > 0) {
        // The write that the rebuild-history limit refused: repeat it exactly once.
        seen.refused = String(last.data.message);
        refusedOnce = content(k - 1);
        phase = 'refused';
        return {
          toolCalls: [call('workspace_write', { path: 'data/r.txt', content: refusedOnce })],
        };
      }
      if (phase === 'refused') {
        seen.correction = corrected(messages);
        phase = 'smaller';
        return {
          toolCalls: [call('workspace_write', { path: 'data/final.txt', content: 'done\n' })],
        };
      }
      if (phase === 'smaller') {
        seen.smaller = last?.data;
        phase = 'done';
        return { content: 'Done.' };
      }
      if (phase === 'read') {
        if (last && 'start' in last.data && last.data.complete === false)
          cursor = last.data.nextCursor as string;
        else {
          cursor = null;
          reads += 1;
          phase = 'write';
        }
      }
      if (phase === 'write' && (k === 6 || k === 12) && reads < (k === 6 ? 1 : 2)) {
        phase = 'read';
        cursor = null;
      }
      if (phase === 'read')
        return {
          toolCalls: [
            call('workspace_read', {
              path: 'src/big.txt',
              maxBytes: 65_536,
              ...(cursor ? { cursor } : {}),
            }),
          ],
        };
      // A transient outage of the primary route late in the run: the fallback carries more.
      if (k === 14) failPrimary = 1;
      const c = content(k);
      k += 1;
      return { toolCalls: [call('workspace_write', { path: 'data/r.txt', content: c })] };
    };
    const r = await run(await codingTask(id, 'Long private run'), ids.pooled!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.refused).toMatch(/recorded write history \d+ bytes/);
    expect(seen.correction).toBe(true);
    expect(seen.smaller).toMatchObject({ written: 'data/final.txt' });
    expect(reads).toBe(2);
    // Without the bounded window the conversation would have been over the job limit.
    expect(
      k * Buffer.byteLength(JSON.stringify(content(0))) + 2 * Buffer.byteLength(big),
    ).toBeGreaterThan(POOL_JOB_MAX_BYTES);
    expect(shortenedSeen).toBe(true);
    expect(sentToModel).toBeLessThan(POOL_JOB_MAX_BYTES);
    const jobs = await modelJobs(r.id);
    for (const j of jobs) {
      expect(Buffer.byteLength(JSON.stringify(j.input))).toBeLessThanOrEqual(POOL_JOB_MAX_BYTES);
      expect(j.input.messages.length).toBeLessThanOrEqual(500);
    }
    // The fallback ran with its larger endpoint metadata, within the limit.
    const wide = jobs.filter((j) => j.input.route === WIDE);
    expect(wide.length).toBeGreaterThan(0);
    expect(JSON.stringify(wide[0]!.input.endpoint).length).toBeGreaterThan(440);
    const ev = await eventsOf(r.id);
    expect(ev.filter((e) => e.type === 'MODEL_FALLBACK')).toHaveLength(1);
    // Original records intact: every accepted write is an event with its artifact.
    const writes = ev.filter(
      (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_write',
    );
    // k overwrites attempted, the last of them refused; then the smaller write.
    expect(writes.length).toBe(k);
    const refused = ev.filter(
      (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_write',
    );
    expect(refused).toHaveLength(2);
    expect(refused[0]!.payload).toMatchObject({ refusal: 'size_limit' });
    // Published: exactly the accepted bytes.
    expect(s.pulls).toHaveLength(1);
    const head = s.pulls[0]!.headSha;
    expect(accepted).not.toBe('');
    expect(s.show(head, 'data/r.txt')).toBe(accepted.trim());
    expect(s.show(head, 'data/final.txt')).toBe('done');
  }, 600_000);

  it('pooled: an irreducibly oversized step creates no pool job and no model charge', async () => {
    // Every page is 64 KiB of characters JSON escapes twice over in a model job.
    const { id } = await repository('window-irreducible', {
      ...BASE_FILES,
      'src/q.txt': '"\\'.repeat(40_000),
    });
    script = (i) =>
      i === 0
        ? {
            toolCalls: Array.from({ length: 6 }, () =>
              call('workspace_read', { path: 'src/q.txt', maxBytes: 65_536 }),
            ),
          }
        : { content: 'Done.' };
    const r = await run(await codingTask(id, 'Oversized'), ids.pooled!);
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(
      /^model_job_too_large: the smallest conversation this model step can send .* (\d+) bytes, more than its limit of 1048576 bytes; nothing was sent to the model$/,
    );
    expect(calls).toBe(1);
    expect(await modelJobs(r.id)).toHaveLength(1);
    expect(await reservations(r.id)).toBe(1);
    const ev = await eventsOf(r.id);
    const failed = ev.find((e) => e.type === 'MODEL_FAILED')!;
    expect(Number(failed.payload.jobBytes)).toBeGreaterThan(POOL_JOB_MAX_BYTES);
    expect(failed.payload.limitBytes).toBe(POOL_JOB_MAX_BYTES);
    const end = ev.find((e) => e.type === 'RUN_FAILED')!;
    expect(end.payload.jobTooLarge).toMatchObject({
      bytes: failed.payload.jobBytes,
      limitBytes: POOL_JOB_MAX_BYTES,
    });
    // The reads themselves are recorded as they happened.
    expect(
      ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read'),
    ).toHaveLength(6);
  }, 300_000);
});

describe('repeated deterministic tool refusal (ADR-0137)', () => {
  const bad = { path: '.git/hooks/pre-commit', content: 'echo owned\n' };
  const repeatBad = (messagesSeen: ChatMessage[][]) => (_i: number, messages: ChatMessage[]) => {
    messagesSeen.push(messages);
    return { toolCalls: [call('workspace_write', bad)] };
  };
  const expectStopped = async (
    r: AgentRun,
    s: RepoStandIn,
    seen: ChatMessage[][],
    /** MODEL_REQUESTED events: one per step (a retried attempt keeps its step's event). */
    requested: number,
  ): Promise<void> => {
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(
      /^repeated_tool_refusal: the agent repeated the same refused workspace_write call after one correction \(path_refused: path \.git\/hooks\/pre-commit is not allowed\); refused at events #\d+, #\d+, #\d+\. Nothing was published\.$/,
    );
    // Three answered model calls, the correction before the third, none after.
    expect(seen).toHaveLength(3);
    expect(corrected(seen[0]!)).toBe(false);
    expect(corrected(seen[1]!)).toBe(false);
    expect(corrected(seen[2]!)).toBe(true);
    const ev = await eventsOf(r.id);
    const refused = ev.filter((e) => e.type === 'TOOL_FAILED');
    expect(refused).toHaveLength(3);
    expect(refused.every((e) => e.payload.refusal === 'path_refused')).toBe(true);
    const end = ev.filter((e) =>
      ['RUN_FAILED', 'RUN_COMPLETED', 'BUDGET_EXHAUSTED', 'RUN_CANCELLED'].includes(e.type),
    );
    expect(end).toHaveLength(1);
    expect(end[0]!.payload.repeatedRefusal).toEqual({
      tool: 'workspace_write',
      code: 'path_refused',
      seqs: refused.map((e) => e.seq),
    });
    expect(r.failureReason).toContain(refused.map((e) => `#${e.seq}`).join(', '));
    // Nothing after the stop: no further model step, no publication.
    expect(ev.at(-1)!.type).toBe('RUN_FAILED');
    expect(ev.filter((e) => e.type === 'MODEL_REQUESTED')).toHaveLength(requested);
    expect(ev.some((e) => e.type === 'PR_OPENED')).toBe(false);
    expect(s.pulls).toHaveLength(0);
    expect(r.usage.steps).toBe(3);
    expect(r.usage.toolCalls).toBe(3);
  };

  it('hosted: the same refused write is corrected once, then ends the run', async () => {
    const { id, s } = await repository('refusal-hosted', BASE_FILES);
    const seen: ChatMessage[][] = [];
    script = repeatBad(seen);
    const r = await run(await codingTask(id, 'Repeat hosted'), ids.hosted!);
    await expectStopped(r, s, seen, 3);
  }, 240_000);

  it('pooled: the same, and transient model and workspace failures never count', async () => {
    const { id, s } = await repository('refusal-pooled', BASE_FILES);
    const seen: ChatMessage[][] = [];
    const inner = repeatBad(seen);
    script = (i, messages) => {
      // A transient outage of the next model call, and of the next workspace job.
      if (i === 0) failPrimary = 1;
      if (i === 1) flakyWrites = 1;
      return inner(i, messages);
    };
    const r = await run(await codingTask(id, 'Repeat pooled'), ids.flaky!);
    expect(failPrimary).toBe(0);
    expect(flakyWrites).toBe(0);
    await expectStopped(r, s, seen, 3);
    // The transient model call was dispatched and failed; nothing was dispatched after the stop.
    const jobs = await modelJobs(r.id);
    expect(jobs).toHaveLength(4);
    const ev = await eventsOf(r.id);
    const lastRefusal = ev.filter((e) => e.type === 'TOOL_FAILED').at(-1)!.seq;
    expect(jobs.every((j) => j.seq < lastRefusal)).toBe(true);
  }, 300_000);

  it.skipIf(!dockerUp)(
    'hosted: a smaller write, a changed path, a successful sibling or a changed workspace lets the run go on',
    async () => {
      const { id, s } = await repository('refusal-progress', BASE_FILES);
      const w = (path: string, content: string) => call('workspace_write', { path, content });
      const corrections: number[] = [];
      script = (i, messages) => {
        if (corrected(messages)) corrections.push(i);
        switch (i) {
          case 0:
          case 1:
            return { toolCalls: [w('.git/hooks/a', 'x')] };
          case 2: // changed path
          case 3:
            return { toolCalls: [w('.git/hooks/b', 'x')] };
          case 4: // the same refusal beside a successful sibling
            return { toolCalls: [w('.git/hooks/b', 'x'), w('ok.txt', '1')] };
          case 5: // the workspace changed: a new streak
          case 6:
            return { toolCalls: [w('.git/hooks/b', 'x')] };
          case 7:
            return { toolCalls: [w('ok.txt', '2')] };
          case 8: // oversized, then a smaller write
          case 9:
            return { toolCalls: [w('big.txt', 'p'.repeat(200_001))] };
          case 10:
            return { toolCalls: [w('big.txt', 'p'.repeat(200_000))] };
          default:
            return { content: 'Done.' };
        }
      };
      const r = await run(await codingTask(id, 'Progress'), ids.hosted!);
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(corrections).toEqual([2, 4, 7, 10]);
      const ev = await eventsOf(r.id);
      expect(ev.filter((e) => e.type === 'TOOL_FAILED').map((e) => e.payload.refusal)).toEqual([
        'path_refused',
        'path_refused',
        'path_refused',
        'path_refused',
        'path_refused',
        'path_refused',
        'path_refused',
        'size_limit',
        'size_limit',
      ]);
      expect(s.pulls).toHaveLength(1);
      expect(s.show(s.pulls[0]!.headSha, 'big.txt')).toBe('p'.repeat(200_000));
      expect(s.show(s.pulls[0]!.headSha, 'ok.txt')).toBe('2');
    },
    300_000,
  );
});

describe('workflow replay (ADR-0137)', () => {
  for (const name of [
    'agent-run-pre-test-repair',
    'agent-run-pool-pre-test-repair',
    'agent-run-pool-pre-output-allowance',
  ])
    it(`${name}: a run recorded before the change replays unchanged`, async () => {
      const file = fileURLToPath(new URL(`../fixtures/histories/${name}.json`, import.meta.url));
      const history = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      await Worker.runReplayHistory({ workflowsPath }, history, name);
    }, 60_000);

  it('the histories recorded here replay deterministically and stop where they stopped', async () => {
    const runs = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE tenant_id = $1 AND state IN ('failed','succeeded','cancelled') ORDER BY created_at`,
      [tenant],
    );
    expect(runs.length).toBeGreaterThanOrEqual(2);
    const histories = await Promise.all(
      runs.map(async ({ id }) => ({
        workflowId: `agent-run-${id}`,
        history: await temporal.workflow.getHandle(`agent-run-${id}`).fetchHistory(),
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
