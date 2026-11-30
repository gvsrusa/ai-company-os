import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy } from '@aicos/contracts';
// @ts-expect-error one-off recorder: the proto JSON writer of the installed SDK
import { historyToJSON } from '/Users/gvsrusa/PWA/ai-company-os/node_modules/.pnpm/@temporalio+common@1.25.0_long@5.3.2_protobufjs@8.8.1/node_modules/@temporalio/common/lib/proto-utils.js';
import { createTestDatabase, type TestDatabase } from '../../tests/support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../../tests/support/api.js';
import { fetchHistory } from '../../tests/support/history.js';
import { seedPortfolio, type Portfolio } from '../../tests/support/catalog.js';
import {
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../../tests/support/runtime.js';

// Round-29 stream A, one-off: records a history with the workflow BEFORE the unique tool-call ID
// check (two calls sharing one explicit ID both ran), as the replay fixture.
let db: TestDatabase;
let api: TestApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let tenant: string;
const taskQueue = `record-ids-${randomUUID()}`;
const model = new ScriptedModel((n) =>
  n === 0
    ? {
        toolCalls: [
          { id: 'dup', name: 'task_details', arguments: {} },
          { id: 'dup', name: 'task_details', arguments: {} },
        ],
      }
    : { content: 'Read it twice; done.' },
);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  tenant = await createTenant(alice, 'record-ids');
  p = await seedPortfolio(alice, tenant);
  const h = { 'X-Tenant-Id': tenant };
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:primary'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
}, 120_000);
afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

it('records the pre-change history', async () => {
  const h = { 'X-Tenant-Id': tenant };
  const agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'rec',
          name: 'rec',
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:primary'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  const t = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        { title: 'Pre-change duplicate ids', description: 'x', acceptanceCriteria: ['Done'] },
        h,
      )
      .expect(201)
  ).body;
  await alice
    .post(
      `/v1/tasks/${t.id}/transitions`,
      { to: 'ready', reason: 'go' },
      { ...h, 'If-Match': `"${t.version}"` },
    )
    .expect(200);
  const r = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId }, h).expect(202)).body,
  );
  const done = AgentRun.parse(
    await waitForRun(alice, tenant, r.id, (x) => x.state !== 'queued' && x.state !== 'running'),
  );
  expect(done.state, done.failureReason ?? '').toBe('succeeded');
  expect(done.usage).toMatchObject({ toolCalls: 2 });
  const history = await fetchHistory(`agent-run-${r.id}`);
  writeFileSync(
    '/Users/gvsrusa/PWA/ai-company-os/tests/fixtures/histories/agent-run-pre-unique-call-ids.json',
    historyToJSON(history),
  );
});
