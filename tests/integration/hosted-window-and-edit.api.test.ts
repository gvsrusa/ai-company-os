import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, WorkerPoolIssued } from '@aicos/contracts';
import {
  HOSTED_MODEL_INPUT_MAX_BYTES,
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
import { workspaceDir } from '../../apps/worker/src/workspace.js';
import { fileRevision } from '../../apps/worker/src/workspace-edit.js';
import { stateOf } from '../../apps/worker/src/working-copy.js';
import { workspaceRevision } from '../../apps/worker/src/publication.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../support/repo-stand-in.js';

/**
 * ADR-0147 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures, private pools over the
 * HTTPS job protocol and the real Docker sandbox:
 *
 * 1. A hosted coding run whose conversation grows past the hosted model-input bound (large
 *    overwrites, a fallback route, a test repair, a worker restart) sends every model step
 *    within the bound, keeps the pinned messages, the repair request and complete turns, records
 *    what it left out, and publishes exactly the tested tree. An irreducible step schedules no
 *    model call and holds no spend; a short run sends its conversation as it is.
 * 2. A targeted edit of a multibyte file on the platform worker and on a compatible private
 *    worker, interrupted after the edit, is recovered, tested and published byte for byte.
 *    A stale revision, a split character, a text mismatch, an oversized result, a prohibited
 *    path and an older private worker are refused with the committed workspace unchanged.
 * 3. Hosted histories recorded before the change, and the ones recorded here, replay.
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
const taskQueue = `hosted-window-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();
const BACKUP = 'test:backup';

type Step = Partial<ModelResponse> & { delayMs?: number };
/** Answered model calls (failed calls never reach the script). */
let calls = 0;
/** The largest serialized conversation any model call received. */
let largest = 0;
let script: (messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
/** Calls on the primary route that fail as a transient outage, before the script. */
let failPrimary = 0;
const scripted = () =>
  new ScriptedModel((_s, messages) => {
    calls += 1;
    largest = Math.max(largest, Buffer.byteLength(JSON.stringify(messages)));
    return script(messages);
  });
class Outage implements ModelAdapter {
  readonly id = 'outage@1';
  readonly provider = 'test';
  readonly model = 'outage';
  readonly pricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 };
  readonly boundsOutput = true;
  serializeRequest(req: ModelRequest) {
    return JSON.stringify(req.messages.length);
  }
  async chat(): Promise<ModelResponse> {
    throw new ModelError('the provider is briefly unavailable', true, 'not_sent');
  }
}
const registry = (route: string): ModelAdapter => {
  if (route === 'test:scripted' && failPrimary > 0) {
    failPrimary -= 1;
    return new Outage();
  }
  return scripted();
};
let n = 0;
const call = (name: string, args: Record<string, unknown> = {}): ToolCall => ({
  id: `call-${n++}`,
  name,
  arguments: args,
});

/**
 * A script that answers each distinct conversation end once, in order: a retried call (an
 * attempt after a worker restart) sees the same last message and gets the same answer.
 */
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
const reservations = async (runId: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM model_spend_reservations WHERE run_id = $1',
      [runId],
    )
  )[0]!.n;

const VALUE = "export const v = 'base';\n";
const GREETING = 'Grüße aus Köln: é€😀\nzweite Zeile: café ✓\n';
const EDITED = GREETING.replace('é€😀', '😀€é → ✓');
const NEAR = 'n'.repeat(199_990);
const BASE_FILES = {
  'src/value.mjs': VALUE,
  'src/greeting.txt': GREETING,
  'src/near.txt': NEAR,
  'test/value.test.mjs': [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { v } from '../src/value.mjs';",
    "test('value', () => assert.equal(v, 'base'));",
    '',
  ].join('\n'),
  'README.md': 'fixture\n',
};
/** ~100 KB serialized each: multibyte text. */
const big = (k: number) => `${k}:${'é'.repeat(50_000)}${'😀'.repeat(100)}END${k}\n`;

/** The exact bytes of a file at a commit of the fixture repository. */
const bytesAt = (s: RepoStandIn, ref: string, file: string) =>
  spawnSync('git', ['-C', s.dir, 'show', `${ref}:${file}`], { maxBuffer: 16 * 1024 * 1024 })
    .stdout as Buffer;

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

/** Something to do while the run is in flight (a worker restart), run by the waiting loop. */
let interrupt: (() => Promise<void>) | null = null;
async function run(taskId: string, agentId: string, testRepair = false) {
  calls = 0;
  largest = 0;
  const started = AgentRun.parse(
    (
      await alice
        .post(`/v1/tasks/${taskId}/runs`, { agentId, ...(testRepair ? { testRepair } : {}) }, h)
        .expect(202)
    ).body,
  );
  const until = Date.now() + 540_000;
  for (;;) {
    if (interrupt) {
      const f = interrupt;
      interrupt = null;
      await f();
    }
    const r = await alice.get(`/v1/agent-runs/${started.id}`, h).expect(200);
    if (r.body.state !== 'queued' && r.body.state !== 'running') return AgentRun.parse(r.body);
    if (Date.now() > until) throw new Error(`run ${started.id} did not finish`);
    await new Promise((res) => setTimeout(res, 250));
  }
}

/** The data of the last tool result the model saw. */
function lastData(messages: ChatMessage[]): Record<string, unknown> {
  const m = [...messages].reverse().find((x) => x.role === 'tool')!;
  return JSON.parse(m.content.split('\n')[1]!) as Record<string, unknown>;
}
/** Data of every tool result of the latest batch, in order. */
function batchData(messages: ChatMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = messages.length - 1; i >= 0 && messages[i]!.role === 'tool'; i -= 1)
    out.unshift(JSON.parse(messages[i]!.content.split('\n')[1]!) as Record<string, unknown>);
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

/** The five refused edits (ADR-0147), given the greeting's current revision. */
const refusedEdits = (revision: string) => {
  const g = Buffer.from(EDITED, 'utf8');
  const emoji = g.indexOf(Buffer.from('😀'));
  return [
    // Stale: the revision of the file before the edit.
    call('workspace_edit', {
      path: 'src/greeting.txt',
      revision: fileRevision(GREETING),
      oldText: 'café',
      newText: 'tea',
    }),
    // A byte offset inside the four-byte emoji.
    call('workspace_edit', {
      path: 'src/greeting.txt',
      revision,
      oldText: '😀',
      newText: 'x',
      start: emoji + 2,
    }),
    // Text that is not in the file.
    call('workspace_edit', {
      path: 'src/greeting.txt',
      revision,
      oldText: 'Grüsse',
      newText: 'Hallo',
    }),
    // A result over the 200000-byte write limit.
    call('workspace_edit', {
      path: 'src/near.txt',
      revision: fileRevision(NEAR),
      oldText: 'n',
      newText: 'n'.repeat(20),
      start: 0,
    }),
    // A prohibited path.
    call('workspace_edit', {
      path: '.github/workflows/ci.yml',
      revision,
      oldText: 'a',
      newText: 'b',
    }),
  ];
};
const REFUSAL_CODES = [
  'stale_revision',
  'split_character',
  'text_mismatch',
  'size_limit',
  'path_refused',
];

/** A pool over the HTTPS job protocol at a reported version, restartable on a fresh disk. */
async function pool(
  name: string,
  version: string,
  wrap?: (real: (raw: unknown) => Promise<unknown>) => (raw: unknown) => Promise<unknown>,
): Promise<{ id: string; restart: () => Promise<void> }> {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  const url = `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`;
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  let stop: () => Promise<void> = async () => undefined;
  const start = async () => {
    // Each start is a worker with its own disk (ADR-0132: never a shared one).
    const root = await mkdtemp(path.join(tmpdir(), 'edit-pool-'));
    const acts = createPoolActivities({
      tenantId: tenant,
      modelFor: () => scripted(),
      log: pino({ level: 'silent' }),
      repoFor,
      testRunners: ['node_test'],
      workspaceRoot: root,
    });
    const activities = wrap
      ? {
          ...acts,
          poolWorkspaceTool: wrap(acts.poolWorkspaceTool) as typeof acts.poolWorkspaceTool,
        }
      : acts;
    const client = createPoolClient({
      apiUrl: url,
      token: issued.token!,
      version,
      activities,
      log: pino({ level: 'silent' }),
      concurrency: 1,
      waitSeconds: 2,
    });
    const running = client.run();
    stop = async () => {
      client.stop();
      await running;
      await rm(root, { recursive: true, force: true });
    };
  };
  await start();
  stops.push(() => stop());
  return {
    id: issued.id,
    restart: async () => {
      await stop();
      await start();
    },
  };
}

let restartCompatible: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, registry, { repoFor });
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'hosted-window-tenant');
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
        allowedModelRoutes: ['test:scripted', BACKUP],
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
  const ref = `env:${tenantSecretPrefix(tenant)}HW_GH_TOKEN`;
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
  ids.hosted = await agent('hosted-engineer', null, ['test:scripted', BACKUP]);
  const compatible = await pool('Compatible pool', 'aicos-private-worker/0.7.0');
  restartCompatible = compatible.restart;
  ids.compatible = await agent('pool-engineer', compatible.id);
  ids.older = await agent(
    'older-pool-engineer',
    (await pool('Older pool', 'aicos-private-worker/0.6.0')).id,
  );
  // A worker that reports the new release but whose strict input refuses the edit (as one built
  // before it would): the job-time refusal stays authoritative.
  ids.misreported = await agent(
    'misreported-pool-engineer',
    (
      await pool('Misreported pool', 'aicos-private-worker/0.7.0', (real) => async (raw) => {
        if ((raw as { name?: unknown }).name === 'workspace_edit')
          throw new PoolJobError(
            'PoolInputInvalid',
            'invalid pool job input: name: Invalid option: expected one of "workspace_list"|"workspace_read"|"workspace_write"|"run_tests"',
          );
        return real(raw);
      })
    ).id,
  );
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe.skipIf(!dockerUp)('bounded hosted conversation and targeted edits (ADR-0147)', () => {
  it('hosted: past the bound, with a fallback, an edit, a worker restart, refused edits and a test repair; every step fits and exactly the tested tree publishes', async () => {
    const { id, s } = await repository('hosted-long', BASE_FILES);
    let revision = '';
    let restarted = false;
    const seen: Record<string, Record<string, unknown> | string | Record<string, unknown>[]> = {};
    let repairSeenLater = false;
    let repairText = '';
    const writes = Array.from({ length: 6 }, (_, k) => (m: ChatMessage[]) => {
      if (k === 2) failPrimary = 1; // the next call's primary route is briefly unavailable
      if (k > 0) expect(lastData(m)).toMatchObject({ written: 'data/r.txt' });
      // ADR-0159: a whole-file replacement names the revision it replaces.
      return {
        toolCalls: [
          call('workspace_write', {
            path: 'data/r.txt',
            content: big(k),
            ...(k > 0 ? { revision: fileRevision(big(k - 1)) } : {}),
          }),
        ],
      };
    });
    script = sequence([
      ...writes,
      () => ({ toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] }),
      (m) => {
        const d = lastData(m);
        seen.firstRead = d;
        return {
          toolCalls: [
            call('workspace_edit', {
              path: 'src/greeting.txt',
              revision: d.revision,
              oldText: 'é€😀',
              newText: '😀€é → ✓',
            }),
          ],
        };
      },
      (m) => {
        seen.edit = lastData(m);
        revision = String(seen.edit.sha256);
        // Interrupt the worker right after the edit: it stops, its working copy is lost, and a
        // new worker takes the run over from its history.
        interrupt = async () => {
          await worker.stop();
          const dir = workspaceDir(runId());
          await rm(dir, { recursive: true, force: true });
          await rm(`${dir}.state.json`, { force: true });
          worker = await startTestWorker(db, taskQueue, registry, { repoFor });
          restarted = true;
        };
        return { toolCalls: [call('workspace_list', { path: 'src' })], delayMs: 1500 };
      },
      () => ({ toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] }),
      (m) => {
        seen.recovered = lastData(m);
        return { toolCalls: refusedEdits(revision) };
      },
      (m) => {
        seen.refusals = batchData(m);
        return { toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] };
      },
      (m) => {
        seen.afterRefusals = lastData(m);
        // A change that fails the tests: the run's one repair is offered.
        return {
          toolCalls: [
            call('workspace_write', {
              path: 'src/value.mjs',
              content: "export const v = 'broken';\n",
              revision: fileRevision(VALUE),
            }),
          ],
        };
      },
      () => ({ content: 'Changed it.' }),
      (m) => {
        repairText = (m.at(-1) as { content: string }).content;
        return {
          toolCalls: [
            call('workspace_write', {
              path: 'src/value.mjs',
              content: VALUE,
              revision: fileRevision("export const v = 'broken';\n"),
            }),
          ],
        };
      },
      (m) => {
        // The kept repair request is still in the conversation after the repair's first turn.
        repairSeenLater = m.some((x) => x.role === 'user' && x.content === repairText);
        return { content: 'Fixed it.' };
      },
    ]);
    let current = '';
    const runId = () => current;
    const taskId = await codingTask(id, 'Long hosted run');
    const startedAt = Date.now();
    // Learn the run id as soon as it exists (the interrupt needs it).
    const watcher = (async () => {
      while (!current && Date.now() - startedAt < 60_000) {
        const rows = await q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [
          taskId,
        ]);
        if (rows[0]) current = rows[0].id;
        else await new Promise((res) => setTimeout(res, 50));
      }
    })();
    const r = await run(taskId, ids.hosted!, true);
    await watcher;
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(restarted).toBe(true);
    // Without the window the conversation would have been over the bound.
    expect(6 * Buffer.byteLength(JSON.stringify(big(0)))).toBeGreaterThan(
      HOSTED_MODEL_INPUT_MAX_BYTES,
    );
    expect(largest).toBeLessThan(HOSTED_MODEL_INPUT_MAX_BYTES);
    const ev = await eventsOf(r.id);
    const requested = ev.filter((e) => e.type === 'MODEL_REQUESTED');
    const windows = requested.map((e) => e.payload.window as Record<string, number>);
    expect(windows.every((w) => w && w.bytesSent <= HOSTED_MODEL_INPUT_MAX_BYTES)).toBe(true);
    expect(windows.every((w) => w.limitBytes === HOSTED_MODEL_INPUT_MAX_BYTES)).toBe(true);
    const bounded = windows.filter((w) => w.omittedTurns + w.shortenedTurns > 0);
    expect(bounded.length).toBeGreaterThan(0);
    expect(bounded.some((w) => w.bytesTotal > HOSTED_MODEL_INPUT_MAX_BYTES)).toBe(true);
    for (const w of bounded) {
      expect(w.bytesOmitted).toBe(w.bytesTotal - w.bytesSent);
      expect(w.messagesSent).toBeLessThanOrEqual(w.messagesTotal + 1);
    }
    // The fallback served one step with the same bounded conversation.
    expect(ev.filter((e) => e.type === 'MODEL_FALLBACK')).toHaveLength(1);
    // The repair was offered once and its request stayed in the conversation.
    expect(ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(1);
    expect(repairText).not.toBe('');
    expect(repairSeenLater).toBe(true);
    // The edit: revision from the whole-file read, the edited bytes and digest recorded.
    expect(seen.firstRead).toMatchObject({ content: GREETING, revision: fileRevision(GREETING) });
    expect(seen.edit).toEqual({
      edited: 'src/greeting.txt',
      sha256: fileRevision(EDITED),
      bytes: Buffer.byteLength(EDITED),
    });
    const edits = ev.filter(
      (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_edit',
    );
    expect(edits).toHaveLength(1);
    expect(edits[0]!.payload).toMatchObject({
      path: 'src/greeting.txt',
      sha256: fileRevision(EDITED),
      revision: fileRevision(GREETING),
      bytes: Buffer.byteLength(EDITED),
    });
    // Recovered after the restart: the rebuilt copy holds the edited bytes.
    expect(seen.recovered).toMatchObject({ content: EDITED, revision: fileRevision(EDITED) });
    // Every refusal recorded with its code; the committed state did not change.
    const refused = ev.filter(
      (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_edit',
    );
    expect(refused.map((e) => e.payload.refusal)).toEqual(REFUSAL_CODES);
    expect(seen.afterRefusals).toMatchObject({ content: EDITED, revision: fileRevision(EDITED) });
    const states = await committedStates(r.id);
    const before = states.filter((x) => x.seq < refused[0]!.seq).at(-1)!.state;
    const after = states.filter((x) => x.seq <= refused.at(-1)!.seq).at(-1)!.state;
    expect(after).toBe(before);
    // Published: exactly the tested tree (the last write of each path and the edited bytes).
    const reports = ev.filter(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    );
    expect(reports).toHaveLength(2);
    expect(reports[1]!.payload).toMatchObject({ report: { outcome: 'passed' } });
    const baseSha = ev.find((e) => e.type === 'WORKSPACE_PREPARED')!.payload.baseSha as string;
    const tested = workspaceRevision(baseSha, [
      { path: 'data/r.txt', content: big(5) },
      { path: 'src/greeting.txt', content: EDITED },
      { path: 'src/value.mjs', content: VALUE },
    ]);
    expect(reports[1]!.payload.revision).toBe(tested);
    expect(s.pulls).toHaveLength(1);
    const head = s.pulls[0]!.headSha;
    expect(bytesAt(s, head, 'src/greeting.txt').equals(Buffer.from(EDITED, 'utf8'))).toBe(true);
    expect(bytesAt(s, head, 'data/r.txt').equals(Buffer.from(big(5), 'utf8'))).toBe(true);
    expect(bytesAt(s, head, 'src/near.txt').equals(Buffer.from(NEAR, 'utf8'))).toBe(true);
  }, 600_000);

  it('hosted: an irreducibly oversized step schedules no model call and holds no spend', async () => {
    const { id } = await repository('hosted-irreducible', {
      ...BASE_FILES,
      'src/big.txt': 'é'.repeat(99_000),
    });
    script = sequence([
      () => ({
        toolCalls: Array.from({ length: 3 }, () => call('workspace_read', { path: 'src/big.txt' })),
      }),
    ]);
    const r = await run(await codingTask(id, 'Oversized hosted'), ids.hosted!);
    expect(r.state).toBe('failed');
    expect(r.failureReason).toMatch(
      /^model_input_too_large: the smallest conversation this model step can send .* makes the model request (\d+) bytes, more than its limit of 524288 bytes; nothing was sent to the model$/,
    );
    expect(calls).toBe(1);
    expect(await reservations(r.id)).toBe(1);
    const ev = await eventsOf(r.id);
    expect(ev.filter((e) => e.type === 'MODEL_REQUESTED')).toHaveLength(1);
    expect(ev.filter((e) => e.type === 'MODEL_FAILED')).toHaveLength(0);
    const end = ev.find((e) => e.type === 'RUN_FAILED')!;
    const info = end.payload.jobTooLarge as { bytes: number; limitBytes: number };
    expect(info.limitBytes).toBe(HOSTED_MODEL_INPUT_MAX_BYTES);
    expect(info.bytes).toBeGreaterThan(HOSTED_MODEL_INPUT_MAX_BYTES);
    expect(r.failureReason).toContain(`request ${info.bytes} bytes`);
    expect(
      ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read'),
    ).toHaveLength(3);
  }, 300_000);

  it('hosted: a short run sends its whole conversation, and offers the edit', async () => {
    const { id } = await repository('hosted-short', BASE_FILES);
    const seen: ChatMessage[][] = [];
    script = sequence([
      (m) => {
        seen.push(m);
        return { toolCalls: [call('workspace_write', { path: 'a.txt', content: 'hello\n' })] };
      },
      (m) => {
        seen.push(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Short hosted'), ids.hosted!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen[0]).toHaveLength(2);
    expect(seen[1]).toHaveLength(4);
    expect(seen[1]!.slice(0, 2)).toEqual(seen[0]);
    expect(seen[0]![0]!.content).toContain('workspace_edit');
    const ev = await eventsOf(r.id);
    // ADR-0151: the hosted worker also offers the literal search (the agent may read);
    // ADR-0156: and a directory's immediate entries. ADR-0164: and the deletion.
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload.offeredTools).toEqual([
      'workspace_edit',
      'workspace_search',
      'workspace_children',
      'workspace_delete',
    ]);
    for (const e of ev.filter((x) => x.type === 'MODEL_REQUESTED'))
      expect(e.payload.window).toMatchObject({
        shortenedTurns: 0,
        omittedTurns: 0,
        bytesOmitted: 0,
      });
  }, 300_000);

  it('compatible private worker: an edit, interrupted, is recovered, tested and published byte for byte; refused edits change nothing', async () => {
    const { id, s } = await repository('pool-edit', BASE_FILES);
    let revision = '';
    const seen: Record<string, Record<string, unknown> | string | Record<string, unknown>[]> = {};
    script = sequence([
      () => ({ toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] }),
      (m) => {
        seen.firstRead = lastData(m);
        return {
          toolCalls: [
            call('workspace_edit', {
              path: 'src/greeting.txt',
              revision: seen.firstRead.revision as string,
              oldText: 'é€😀',
              newText: '😀€é → ✓',
            }),
          ],
        };
      },
      (m) => {
        seen.edit = lastData(m);
        revision = String(seen.edit.sha256);
        // The private worker stops after the edit; a new one, on its own disk, takes over.
        interrupt = () => restartCompatible();
        return { toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })], delayMs: 500 };
      },
      (m) => {
        seen.recovered = lastData(m);
        return { toolCalls: refusedEdits(revision) };
      },
      (m) => {
        seen.refusals = batchData(m);
        return { toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] };
      },
      (m) => {
        seen.afterRefusals = lastData(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Pool edit'), ids.compatible!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.firstRead).toMatchObject({ content: GREETING, revision: fileRevision(GREETING) });
    expect(seen.edit).toEqual({
      edited: 'src/greeting.txt',
      sha256: fileRevision(EDITED),
      bytes: Buffer.byteLength(EDITED),
    });
    expect(seen.recovered).toMatchObject({ content: EDITED, revision: fileRevision(EDITED) });
    expect(seen.afterRefusals).toMatchObject({ content: EDITED });
    const ev = await eventsOf(r.id);
    const refused = ev.filter(
      (e) => e.type === 'TOOL_FAILED' && e.payload.tool === 'workspace_edit',
    );
    expect(refused.map((e) => e.payload.refusal)).toEqual(REFUSAL_CODES);
    const states = await committedStates(r.id);
    const before = states.filter((x) => x.seq < refused[0]!.seq).at(-1)!.state;
    const after = states.filter((x) => x.seq <= refused.at(-1)!.seq).at(-1)!.state;
    expect(after).toBe(before);
    // The edit job needed the feature and named the operation; the copy was rebuilt after the
    // restart from the run's records (the recorded edit included).
    const jobs = await q<{ input: Record<string, unknown>; needs: string[]; operation: string }>(
      `SELECT input, needs, operation FROM pool_jobs WHERE run_id = $1 AND kind = 'workspace_tool' ORDER BY created_at`,
      [r.id],
    );
    const editJobs = jobs.filter((j) => j.input.name === 'workspace_edit');
    expect(editJobs.length).toBeGreaterThanOrEqual(6);
    expect(editJobs.every((j) => j.needs.includes('workspace_edit'))).toBe(true);
    expect(editJobs.every((j) => j.operation === 'workspace_edit')).toBe(true);
    expect(
      editJobs.every(
        (j) =>
          typeof (j.input.edit as { maxSerializedBytes?: unknown })?.maxSerializedBytes ===
          'number',
      ),
    ).toBe(true);
    const rebuilt = jobs.find((j) => j.input.recovery);
    const prepared = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM pool_jobs WHERE run_id = $1 AND kind = 'prepare_workspace'`,
      [r.id],
    );
    expect(Boolean(rebuilt) || prepared[0]!.n > 1).toBe(true);
    if (rebuilt)
      expect(
        (rebuilt.input.recovery as { writes: { path: string; content: string }[] }).writes,
      ).toEqual([{ path: 'src/greeting.txt', content: EDITED }]);
    // Published from a clean copy of the records: exactly the edited bytes.
    const reports = ev.filter(
      (e) => e.type === 'SANDBOX_EXECUTED' && e.payload.purpose === 'pre-publish verification',
    );
    expect(reports.at(-1)!.payload).toMatchObject({ report: { outcome: 'passed' } });
    expect(s.pulls).toHaveLength(1);
    const head = s.pulls[0]!.headSha;
    expect(bytesAt(s, head, 'src/greeting.txt').equals(Buffer.from(EDITED, 'utf8'))).toBe(true);
    expect(bytesAt(s, head, 'src/near.txt').equals(Buffer.from(NEAR, 'utf8'))).toBe(true);
  }, 600_000);

  it('an older private worker: the edit is not offered, and a call to it is refused with nothing changed', async () => {
    const { id, s } = await repository('pool-older', BASE_FILES);
    const seen: Record<string, Record<string, unknown> | string | Record<string, unknown>[]> = {};
    script = sequence([
      (m) => {
        seen.prompt = m[0]!.content;
        return { toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] };
      },
      (m) => {
        seen.read = lastData(m);
        return {
          toolCalls: [
            call('workspace_edit', {
              path: 'src/greeting.txt',
              revision: fileRevision(GREETING),
              oldText: 'é€😀',
              newText: 'x',
            }),
          ],
        };
      },
      (m) => {
        seen.refusal = (m.at(-1) as { content: string }).content;
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Older pool edit'), ids.older!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(seen.prompt).not.toContain('workspace_edit');
    // A whole-file read names no revision where no edit is offered.
    expect(seen.read).toEqual({ path: 'src/greeting.txt', content: GREETING });
    expect(seen.refusal).toMatch(/^Refused: tool "workspace_edit" is not offered on this run/);
    const ev = await eventsOf(r.id);
    expect(ev.find((e) => e.type === 'RUN_STARTED')!.payload.offeredTools).toBeUndefined();
    expect(ev.filter((e) => e.type === 'TOOL_REJECTED')).toHaveLength(1);
    const models = await q<{ input: { tools: { name: string }[] } }>(
      `SELECT input FROM pool_jobs WHERE run_id = $1 AND kind = 'model_step'`,
      [r.id],
    );
    expect(models.length).toBeGreaterThan(0);
    for (const j of models)
      expect(j.input.tools.map((t) => t.name)).not.toContain('workspace_edit');
    expect(
      (
        await q('SELECT 1 FROM pool_jobs WHERE run_id = $1 AND operation = $2', [
          r.id,
          'workspace_edit',
        ])
      ).length,
    ).toBe(0);
    expect((await committedStates(r.id)).length).toBe(1);
    expect(s.pulls).toHaveLength(0);
  }, 300_000);

  it('a private worker whose input refuses the edit: the call fails visibly with nothing changed', async () => {
    const { id, s } = await repository('pool-misreported', BASE_FILES);
    const seen: Record<string, Record<string, unknown> | string | Record<string, unknown>[]> = {};
    script = sequence([
      () => ({ toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] }),
      (m) => ({
        toolCalls: [
          call('workspace_edit', {
            path: 'src/greeting.txt',
            revision: lastData(m).revision as string,
            oldText: 'é€😀',
            newText: 'x',
          }),
        ],
      }),
      (m) => {
        seen.error = lastData(m);
        return { toolCalls: [call('workspace_read', { path: 'src/greeting.txt' })] };
      },
      (m) => {
        seen.after = lastData(m);
        return { content: 'Done.' };
      },
    ]);
    const r = await run(await codingTask(id, 'Misreported pool edit'), ids.misreported!);
    expect(r.state, r.failureReason ?? '').toBe('succeeded');
    expect(String(seen.error?.message)).toMatch(
      /^the private worker is older than aicos-private-worker\/0\.7\.0 and cannot make a targeted edit; nothing was changed/,
    );
    expect(seen.after).toMatchObject({ content: GREETING, revision: fileRevision(GREETING) });
    expect((await committedStates(r.id)).length).toBe(1);
    expect(s.pulls).toHaveLength(0);
  }, 300_000);
});

describe('workflow replay (ADR-0147)', () => {
  for (const name of [
    'agent-run-hosted-pre-window',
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
    expect(runs.length).toBeGreaterThanOrEqual(dockerUp ? 6 : 0);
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
