import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { events, waitForRun } from '../support/runtime.js';
import { pgUrl } from '../support/env.js';

/**
 * NFR-004 / M3 exit gate: a run survives the worker process being killed (SIGKILL) mid-model-call
 * and completes on a new worker process. Uses the production worker entrypoint and a REAL local
 * model (Ollama, default route ollama:qwen3:4b). Skips with a visible reason if Ollama is down.
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const ollamaUp = await fetch(`${OLLAMA}/api/version`).then(
  (r) => r.ok,
  () => false,
);

let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
const taskQueue = `recovery-${randomUUID()}`;
const workers: ChildProcess[] = [];

function spawnWorker(): ChildProcess {
  const binary =
    process.env.AICOS_WORKFLOW_WORKER_BIN ?? resolve('target/debug/aicos-workflow-worker');
  const child = spawn(binary, ['--hosted'], {
    env: {
      ...process.env,
      WORKER_DATABASE_URL: pgUrl('aicos_worker', db.name),
      TEMPORAL_TASK_QUEUE: taskQueue,
      WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
      OLLAMA_URL: OLLAMA,
      LOG_LEVEL: 'warn',
      RELAY_DATABASE_URL: '',
      // Not the default 4002: a developer's running worker holds it, and the spawned worker
      // would exit on EADDRINUSE before polling.
      WORKER_HEALTH_PORT: String(14_000 + Math.floor(Math.random() * 1000)),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  workers.push(child);
  return child;
}

describe.skipIf(!ollamaUp)('durable run recovery with a real local model', () => {
  beforeAll(async () => {
    db = await createTestDatabase();
    api = await startRustApi(db, { taskQueue });
    alice = await api.as('alice@alpha.test');
    const tenant = await createTenant(alice, 'recovery-tenant');
    p = await seedPortfolio(alice, tenant);
    h = { 'X-Tenant-Id': tenant };
  }, 120_000);

  afterAll(async () => {
    for (const w of workers) if (w.exitCode === null) w.kill('SIGKILL');
    await api?.close();
    await db?.drop();
  });

  it(
    'completes after SIGKILL of the worker during a model call',
    { timeout: 300_000 },
    async () => {
      const agentId = (
        await alice
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'researcher',
              name: 'Rae',
              roleTitle: 'Integration researcher',
              instructions:
                'Use catalog_search to find registered APIs. Answer with the HTTP method and path. Keep answers short.',
              allowedTools: ['catalog_search'],
              modelRoute: 'ollama:qwen3:4b',
            },
            h,
          )
          .expect(201)
      ).body.id;
      const taskId = (
        await alice
          .post(
            `/v1/projects/${p.analyticsProject}/tasks`,
            {
              title: 'Which registered API returns a single order?',
              acceptanceCriteria: ['States HTTP method and path'],
            },
            h,
          )
          .expect(201)
      ).body.id;
      await alice
        .post(
          `/v1/tasks/${taskId}/transitions`,
          { to: 'ready', reason: 'go' },
          { ...h, 'If-Match': '"1"' },
        )
        .expect(200);

      const first = spawnWorker();
      const run = AgentRun.parse(
        (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202)).body,
      );
      // Wait until the first model call is in flight, then kill the worker hard.
      const until = Date.now() + 120_000;
      while (
        !(await events(alice, h['X-Tenant-Id']!, run.id)).some((e) => e.type === 'MODEL_REQUESTED')
      ) {
        if (Date.now() > until) throw new Error('model call never started');
        await new Promise((r) => setTimeout(r, 200));
      }
      first.kill('SIGKILL');
      await new Promise((r) => first.once('exit', r));
      expect((await alice.get(`/v1/agent-runs/${run.id}`, h)).body.state).toBe('running');

      spawnWorker();
      const done = AgentRun.parse(
        await waitForRun(
          alice,
          h['X-Tenant-Id']!,
          run.id,
          (r) => r.state !== 'queued' && r.state !== 'running',
          240_000,
        ),
      );
      expect(done.state).toBe('succeeded');
      expect(done.adapterId).toBe('ollama-chat@1');
      expect(done.usage.promptTokens).toBeGreaterThan(0);
      expect(done.output?.length ?? 0).toBeGreaterThan(0);
      const ev = await events(alice, h['X-Tenant-Id']!, run.id);
      expect(new Set(ev.map((e) => e.seq)).size).toBe(ev.length);
      expect(ev.at(-1)?.type).toBe('RUN_COMPLETED');
      expect((await alice.get(`/v1/tasks/${taskId}`, h)).body.task.state).toBe('in_review');
    },
  );
});

it.skipIf(ollamaUp)(
  'recovery test needs a local Ollama at OLLAMA_URL (skipped: unreachable)',
  () => {
    expect(ollamaUp).toBe(false);
  },
);
