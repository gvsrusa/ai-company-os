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
import { createTestDatabase, type TestDatabase } from '../../tests/support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../../tests/support/api.js';
import { fetchHistory } from '../../tests/support/history.js';
import { seedPortfolio, type Portfolio } from '../../tests/support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../../tests/support/runtime.js';
import { repoStandIn, type RepoStandIn } from '../../tests/support/repo-stand-in.js';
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

import { writeFileSync } from 'node:fs';

describe('record pre-change A B A B histories', () => {
  for (const mode of ['hosted', 'pooled'] as const)
    it(`${mode}`, async () => {
      const { id } = await repository(`rr-precycle-${mode}`);
      let next: string | undefined;
      script = (i, messages) => {
        if (i === 0) return { toolCalls: [read()] };
        if (i === 1) {
          next = String(lastData(messages)?.nextCursor);
          return { toolCalls: [read(next)] };
        }
        if (i >= 6) return { content: 'Done.' };
        return { toolCalls: [i % 2 === 0 ? read() : read(next)] };
      };
      const r = await run(await codingTask(id, `Pre cycle ${mode}`), ids[mode]!);
      // Before the change the A B A B A B cycle goes on to the final answer.
      expect(r.state, r.failureReason ?? '').toBe('succeeded');
      expect(calls).toBe(7);
      const history = await fetchHistory(`agent-run-${r.id}`);
      const out = fileURLToPath(
        new URL(`../../tests/fixtures/histories/agent-run-${mode === 'hosted' ? '' : 'pool-'}pre-read-cycle.json`, import.meta.url),
      );
      writeFileSync(out, JSON.stringify(history));
    }, 300_000);
});
