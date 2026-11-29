import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { pino } from 'pino';
import { Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, RunEvidence, WorkerPoolIssued } from '@aicos/contracts';
import type { ChatMessage, ModelResponse } from '@aicos/agent-runtime';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from '../../apps/worker/src/pool.js';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { PRIVATE_WORKER_VERSION } from '../../apps/worker/src/private-env.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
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
 * ADR-0169 with real PostgreSQL, Keycloak tokens, Temporal, git fixtures and a private pool over
 * the HTTPS job protocol: the same complete batch of successful workspace reads of an unchanged
 * page in consecutive turns earns one correction naming the path and its continuation, and a
 * third such batch ends the run with links to the repeated reads (hosted and private alike).
 * Pagination, rereading after an edit and a mixed batch go on. During a repair the cutoff ends
 * the attempt by the run's publication choice. Older histories replay unchanged.
 */
const dockerUp = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let connection = '';
const ids: Record<string, string> = {};
const taskQueue = `repeated-read-${randomUUID()}`;
const stops: (() => Promise<void>)[] = [];
const standIns = new Map<string, RepoStandIn>();

type Step = Partial<ModelResponse>;
let calls = 0;
let script: (i: number, messages: ChatMessage[]) => Step = () => ({ content: 'nothing' });
const scripted = () =>
  new ScriptedModel((_s, messages) => {
    const i = calls;
    calls += 1;
    return script(i, messages);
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

const BIG = Array.from({ length: 30 }, (_, i) => `line ${String(i).padStart(2, '0')}\n`).join('');
const ADD_TEST = [
  "import test from 'node:test';",
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/add.mjs';",
  "test('adds', () => assert.equal(add(2, 3), 5));",
  '',
].join('\n');
const FILES = {
  'src/big.txt': BIG,
  'src/add.mjs': 'export const add = (a, b) => a + b;\n',
  'test/add.test.mjs': ADD_TEST,
};
const BROKEN = 'export const add = (a, b) => a - b;\n';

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

async function run(taskId: string, agentId: string, opts: Record<string, unknown> = {}) {
  calls = 0;
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId, ...opts }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      300_000,
    ),
  );
}

const read = (cursor?: string) =>
  call('workspace_read', { path: 'src/big.txt', maxBytes: 64, ...(cursor ? { cursor } : {}) });
const corrected = (messages: ChatMessage[]) => {
  const last = messages.at(-1);
  return (
    last?.role === 'user' &&
    last.content.startsWith('[Platform note] Your last 2 turns read the same unchanged page')
  );
};
/** The data of the last tool result the model saw. */
const lastData = (messages: ChatMessage[]) => {
  const m = [...messages].reverse().find((x) => x.role === 'tool');
  return m ? (JSON.parse(m.content.split('\n')[1]!) as Record<string, unknown>) : null;
};

async function pool(name: string): Promise<string> {
  const issued = WorkerPoolIssued.parse(
    (await alice.post(`/v1/companies/${p.company}/worker-pools`, { name }, h).expect(201)).body,
  );
  await api.anon
    .post('/v1/worker-pools/heartbeat', { version: PRIVATE_WORKER_VERSION })
    .set('Authorization', `Bearer ${issued.token}`)
    .expect(200);
  const client = createPoolClient({
    apiUrl: `http://127.0.0.1:${(api.server.address() as AddressInfo).port}`,
    token: issued.token!,
    version: PRIVATE_WORKER_VERSION,
    activities: createPoolActivities({
      tenantId: tenant,
      modelFor: () => scripted(),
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
  return issued.id;
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  await new Promise<void>((res) => api.server.listen(0, '127.0.0.1', res));
  worker = await startTestWorker(db, taskQueue, scripted, { repoFor });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'repeated-read-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'repeated-read-other') };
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
        maxSteps: 20,
        maxToolCalls: 30,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 900,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  const ref = `env:${tenantSecretPrefix(tenant)}RR_GH_TOKEN`;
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
}, 180_000);

afterAll(async () => {
  for (const stop of stops.reverse()) await stop().catch(() => undefined);
  await worker?.stop();
  await api?.close();
  await db?.drop();
  for (const s of standIns.values()) s.remove();
});

describe('repeated successful workspace reads (ADR-0169)', () => {
  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}: the same unchanged page is corrected once, then ends the run with links to the reads`, async () => {
      const { id, s } = await repository(`rr-stop-${mode}`);
      const seen: ChatMessage[][] = [];
      script = (_i, messages) => {
        seen.push(messages);
        return { toolCalls: [read()] };
      };
      const r = await run(await codingTask(id, `Reread ${mode}`), ids[mode]!);
      expect(r.state).toBe('failed');
      // Three answered model calls, the correction before the third, none after.
      expect(calls).toBe(3);
      expect(seen.map(corrected)).toEqual([false, false, true]);
      const note = seen[2]!.at(-1)!.content;
      expect(note).toContain('page of src/big.txt bytes 0-64');
      const page = lastData(seen[2]!.slice(0, -1))!;
      expect(page).toMatchObject({ path: 'src/big.txt', start: 0, end: 64, complete: false });
      expect(note).toContain(`The next page continues with cursor ${String(page.nextCursor)}`);
      const ev = await eventsOf(r.id);
      const reads = ev.filter(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
      );
      expect(reads).toHaveLength(3);
      expect(r.failureReason).toBe(
        `repeated_workspace_read: the agent repeated the same workspace_read of src/big.txt (bytes 0-64) after one correction while the file stayed unchanged; read at events ${reads.map((e) => `#${e.seq}`).join(', ')}. Nothing was published.`,
      );
      const end = ev.at(-1)!;
      expect(end.type).toBe('RUN_FAILED');
      expect(end.payload.repeatedRead).toEqual({
        tool: 'workspace_read',
        path: 'src/big.txt',
        seqs: reads.map((e) => e.seq),
      });
      // Event references only: the terminal record holds no file content.
      expect(JSON.stringify(end.payload)).not.toContain('line 00');
      expect(ev.filter((e) => e.type === 'MODEL_REQUESTED')).toHaveLength(3);
      expect(r.usage).toMatchObject({ steps: 3, toolCalls: 3 });
      expect(s.pulls).toHaveLength(0);
      // The inspector cites each repeated read where it is recorded; another tenant sees nothing.
      const evidence = RunEvidence.parse(
        (await alice.get(`/v1/agent-runs/${r.id}/evidence`, h).expect(200)).body,
      );
      expect(evidence.repeatedRead).toEqual({
        path: 'src/big.txt',
        cited: reads.map((e) => ({ seq: e.seq, place: expect.objectContaining({ seq: e.seq }) })),
      });
      expect(evidence.refusal).toBeNull();
      await bob.get(`/v1/agent-runs/${r.id}/evidence`, bh).expect(404);
    }, 300_000);

  for (const mode of ['hosted', 'pooled'] as const)
    it.skipIf(!dockerUp)(
      `${mode}: pagination, rereading after an edit and a mixed batch go on`,
      async () => {
        const { id, s } = await repository(`rr-go-${mode}`);
        const corrections: number[] = [];
        let cursor: string | undefined;
        script = (i, messages) => {
          if (corrected(messages)) corrections.push(i);
          const last = lastData(messages);
          switch (i) {
            case 0:
            case 1: // the same page twice: one correction
              return { toolCalls: [read()] };
            case 2: // the next page (as the correction says)
              cursor = String(last?.nextCursor);
              return { toolCalls: [read(cursor)] };
            case 3: // an edit of another file resets the streak
              return {
                toolCalls: [
                  call('workspace_write', {
                    path: 'NOTES.md',
                    content: 'notes\n',
                  }),
                ],
              };
            case 4:
            case 5: // first page again after the edit: a new streak, corrected once
              return { toolCalls: [read()] };
            case 6: // a mixed batch resets it
              return { toolCalls: [read(), call('workspace_list', { path: 'src' })] };
            case 7:
              return { toolCalls: [read()] };
            case 8: // the edit of the read file itself: the page changes
              return {
                toolCalls: [
                  call('workspace_write', {
                    path: 'src/big.txt',
                    content: `changed\n${BIG}`,
                    revision: fileRevision(BIG),
                  }),
                ],
              };
            case 9:
            case 10:
              return { toolCalls: [read()] };
            case 11: // pagination through the rest of the file: every page is another page
            case 12:
            case 13:
              return { toolCalls: [read(String(last?.nextCursor))] };
            default:
              return { content: 'Done.' };
          }
        };
        const r = await run(await codingTask(id, `Progress ${mode}`), ids[mode]!);
        expect(r.state, r.failureReason ?? '').toBe('succeeded');
        expect(corrections).toEqual([2, 6, 11]);
        expect(calls).toBe(15);
        const ev = await eventsOf(r.id);
        // The last page reached the end of the changed file.
        const last = ev.filter(
          (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
        );
        expect(last).toHaveLength(12);
        expect(last.at(-1)!.payload).toMatchObject({ complete: true });
        expect(s.pulls).toHaveLength(1);
      },
      420_000,
    );

  it.skipIf(!dockerUp)(
    'hosted, during a repair: the cutoff ends the attempt and the publication choice withholds it',
    async () => {
      const { id, s } = await repository('rr-repair-gated');
      script = (i) =>
        i === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: BROKEN,
                  revision: fileRevision(FILES['src/add.mjs']),
                }),
              ],
            }
          : i === 1
            ? { content: 'Done.' }
            : { toolCalls: [read()] };
      const r = await run(await codingTask(id, 'Repair reread gated'), ids.hosted!, {
        testRepair: true,
        publishOnlyIfGreen: true,
      });
      expect(r.state).toBe('failed');
      expect(r.failureReason).toMatch(/^publication_withheld: /);
      expect(r.output).toContain(
        'The repair attempt stopped before the agent finished it (repeated_workspace_read: the agent repeated the same workspace_read of src/big.txt',
      );
      expect(calls).toBe(5);
      const ev = await eventsOf(r.id);
      expect(ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(1);
      expect(ev.filter((e) => e.type === 'PUBLICATION_WITHHELD')).toHaveLength(1);
      const end = ev.at(-1)!;
      expect(end.type).toBe('RUN_FAILED');
      expect(end.payload.repeatedRead).toMatchObject({
        tool: 'workspace_read',
        path: 'src/big.txt',
      });
      expect(s.pulls).toHaveLength(0);
      expect(s.commits).toHaveLength(0);
    },
    300_000,
  );

  it.skipIf(!dockerUp)(
    'pooled, during a repair without the choice: the workspace is published as it stands, as a draft',
    async () => {
      const { id, s } = await repository('rr-repair-open');
      script = (i) =>
        i === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: BROKEN,
                  revision: fileRevision(FILES['src/add.mjs']),
                }),
              ],
            }
          : i === 1
            ? { content: 'Done.' }
            : { toolCalls: [read()] };
      const r = await run(await codingTask(id, 'Repair reread open'), ids.pooled!, {
        testRepair: true,
      });
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(r.output).toContain('repeated_workspace_read');
      expect(r.output).toContain('the workspace was published as it stands');
      expect(calls).toBe(5);
      const end = (await eventsOf(r.id)).at(-1)!;
      expect(end.type).toBe('RUN_COMPLETED');
      expect(end.payload.repeatedRead).toMatchObject({
        tool: 'workspace_read',
        path: 'src/big.txt',
      });
      expect(s.pulls).toHaveLength(1);
      expect(s.pulls[0]).toMatchObject({ draft: true });
    },
    300_000,
  );
});

/** ADR-0177: the correction for two pages read in turn. */
const cycleCorrected = (messages: ChatMessage[]) => {
  const last = messages.at(-1);
  return (
    last?.role === 'user' &&
    last.content.startsWith('[Platform note] Your last 4 turns alternated between the same two')
  );
};
/** Reads the first page, then (from `from`) the first and second pages in turn. */
const alternate = (from: number) => {
  let second: string | undefined;
  return (i: number, messages: ChatMessage[]) => {
    if (i === from + 1) second = String(lastData(messages)?.nextCursor);
    return { toolCalls: [(i - from) % 2 === 0 ? read() : read(second)] };
  };
};

describe('two unchanged pages read in turn (ADR-0177)', () => {
  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}: A B A B is corrected once naming both pages, A B again ends the run`, async () => {
      const { id, s } = await repository(`rc-stop-${mode}`);
      const seen: ChatMessage[][] = [];
      const ab = alternate(0);
      script = (i, messages) => {
        seen.push(messages);
        return ab(i, messages);
      };
      const r = await run(await codingTask(id, `Cycle ${mode}`), ids[mode]!);
      expect(r.state).toBe('failed');
      // Six answered model calls, the one correction before the fifth, none after the cutoff.
      expect(calls).toBe(6);
      expect(seen.map(cycleCorrected)).toEqual([false, false, false, false, true, false]);
      expect(seen.map(corrected)).toEqual([false, false, false, false, false, false]);
      const note = seen[4]!.at(-1)!.content;
      expect(note).toContain(
        'pages, src/big.txt bytes 0-64 and src/big.txt bytes 64-128, and got the same content',
      );
      const second = lastData(seen[4]!.slice(0, -1))!;
      expect(second).toMatchObject({ path: 'src/big.txt', start: 64, end: 128 });
      expect(note).toContain(
        `After src/big.txt bytes 64-128, the next page continues with cursor ${String(second.nextCursor)}`,
      );
      expect(note).toMatch(/After src\/big\.txt bytes 0-64, the next page continues with cursor /);
      const ev = await eventsOf(r.id);
      const reads = ev.filter(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
      );
      expect(reads).toHaveLength(6);
      expect(r.failureReason).toBe(
        `repeated_workspace_read: the agent kept alternating between the same workspace_read of src/big.txt bytes 0-64 and src/big.txt bytes 64-128 after one correction while the files stayed unchanged; read at events ${reads.map((e) => `#${e.seq}`).join(', ')}. Nothing was published.`,
      );
      const end = ev.at(-1)!;
      expect(end.type).toBe('RUN_FAILED');
      expect(end.payload.repeatedRead).toEqual({
        tool: 'workspace_read',
        path: 'src/big.txt',
        seqs: reads.map((e) => e.seq),
      });
      expect(JSON.stringify(end.payload)).not.toContain('line 00');
      expect(ev.filter((e) => e.type === 'MODEL_REQUESTED')).toHaveLength(6);
      expect(r.usage).toMatchObject({ steps: 6, toolCalls: 6 });
      expect(s.pulls).toHaveLength(0);
      const evidence = RunEvidence.parse(
        (await alice.get(`/v1/agent-runs/${r.id}/evidence`, h).expect(200)).body,
      );
      expect(evidence.repeatedRead).toEqual({
        path: 'src/big.txt',
        cited: reads.map((e) => ({ seq: e.seq, place: expect.objectContaining({ seq: e.seq }) })),
      });
      await bob.get(`/v1/agent-runs/${r.id}/evidence`, bh).expect(404);
    }, 300_000);

  for (const mode of ['hosted', 'pooled'] as const)
    it.skipIf(!dockerUp)(
      `${mode}: a test between reads, a reread after an edit, a changed second page and pagination go on`,
      async () => {
        const { id, s } = await repository(`rc-go-${mode}`);
        const corrections: number[] = [];
        const ab = alternate(0);
        let second: string | undefined;
        script = (i, messages) => {
          if (cycleCorrected(messages) || corrected(messages)) corrections.push(i);
          const last = lastData(messages);
          switch (i) {
            case 0:
            case 1:
            case 2:
            case 3: // A B A B: one correction
            case 5:
            case 6:
            case 7: // A B A after a test run: the cycle starts over
              return ab(i < 4 ? i : i - 5, messages);
            case 4: // a test run between reads clears it
              return { toolCalls: [call('run_tests', {})] };
            case 8: // an edit of the read file: both pages change
              return {
                toolCalls: [
                  call('workspace_write', {
                    path: 'src/big.txt',
                    content: `changed\n${BIG}`,
                    revision: fileRevision(BIG),
                  }),
                ],
              };
            case 9:
            case 11: // the useful reread of the changed first page
              return { toolCalls: [read()] };
            case 10:
              return { toolCalls: [read(String(last?.nextCursor))] };
            case 12: // the second page's own continuation: a changed second page
              second = String(last?.nextCursor);
              return { toolCalls: [read(String(lastData(messages.slice(0, -2))?.nextCursor))] };
            case 13:
              return { toolCalls: [read()] };
            case 14:
            case 15:
            case 16: // pagination through the rest of the file
              return { toolCalls: [read(i === 14 ? second : String(last?.nextCursor))] };
            default:
              return { content: 'Done.' };
          }
        };
        const r = await run(await codingTask(id, `Cycle go ${mode}`), ids[mode]!);
        expect(r.state, r.failureReason ?? '').toBe('succeeded');
        expect(corrections).toEqual([4]);
        expect(calls).toBe(18);
        const ev = await eventsOf(r.id);
        const reads = ev.filter(
          (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
        );
        expect(reads.map((e) => [e.payload.start, e.payload.end])).toEqual([
          [0, 64],
          [64, 128],
          [0, 64],
          [64, 128],
          [0, 64],
          [64, 128],
          [0, 64],
          [0, 64],
          [64, 128],
          [0, 64],
          [128, 192],
          [0, 64],
          [64, 128],
          [128, 192],
          [192, 248],
        ]);
        expect(reads.at(-1)!.payload).toMatchObject({ complete: true });
        expect(
          ev.filter((e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'run_tests'),
        ).toHaveLength(1);
        expect(s.pulls).toHaveLength(1);
      },
      420_000,
    );

  it.skipIf(!dockerUp)(
    'hosted, during a gated repair: the completed cycle ends the attempt and the choice withholds it',
    async () => {
      const { id, s } = await repository('rc-repair-gated');
      const ab = alternate(2);
      script = (i, messages) =>
        i === 0
          ? {
              toolCalls: [
                call('workspace_write', {
                  path: 'src/add.mjs',
                  content: BROKEN,
                  revision: fileRevision(FILES['src/add.mjs']),
                }),
              ],
            }
          : i === 1
            ? { content: 'Done.' }
            : ab(i, messages);
      const r = await run(await codingTask(id, 'Repair cycle gated'), ids.hosted!, {
        testRepair: true,
        publishOnlyIfGreen: true,
      });
      expect(r.state).toBe('failed');
      expect(r.failureReason).toMatch(/^publication_withheld: /);
      expect(r.output).toContain(
        'The repair attempt stopped before the agent finished it (repeated_workspace_read: the agent kept alternating between the same workspace_read of src/big.txt bytes 0-64 and src/big.txt bytes 64-128',
      );
      expect(calls).toBe(8);
      const ev = await eventsOf(r.id);
      expect(ev.filter((e) => e.type === 'TEST_REPAIR_REQUESTED')).toHaveLength(1);
      expect(ev.filter((e) => e.type === 'PUBLICATION_WITHHELD')).toHaveLength(1);
      const reads = ev.filter(
        (e) => e.type === 'TOOL_SUCCEEDED' && e.payload.tool === 'workspace_read',
      );
      const end = ev.at(-1)!;
      expect(end.type).toBe('RUN_FAILED');
      expect(end.payload.repeatedRead).toEqual({
        tool: 'workspace_read',
        path: 'src/big.txt',
        seqs: reads.map((e) => e.seq),
      });
      expect(s.pulls).toHaveLength(0);
      expect(s.commits).toHaveLength(0);
    },
    300_000,
  );
});

describe('workflow replay (ADR-0169)', () => {
  for (const name of [
    'agent-run-pre-test-repair',
    'agent-run-pool-pre-test-repair',
    'agent-run-pool-pre-output-allowance',
    'agent-run-hosted-pre-window',
    'agent-run-pre-token-limit',
    'agent-run-pre-content-filter',
    // ADR-0177: A B A B A B then a final answer, recorded before the cycle cutoff.
    'agent-run-pre-read-cycle',
    'agent-run-pool-pre-read-cycle',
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
