import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { readdir } from 'node:fs/promises';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { workflowsPath } from '../../apps/worker/src/worker.js';
import { createTestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { TEST_ENVELOPE_KEY } from '../support/api.js';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
const namespace = process.env.TEMPORAL_NAMESPACE ?? 'aicos';
const taskQueue = 'native-workflows-' + randomUUID();
let stopNative: (() => Promise<void>) | undefined;
let connection: Connection;
let activityConnection: NativeConnection;
let activities: Worker;
let serving: Promise<void>;
let client: Client;
const recorded: [string, string][] = [];
const activity = (outcome: string) => async (token: string) => {
  if (token.startsWith('refused-')) throw Error('fixture activity refused');
  return outcome;
};
const failed = async (token: string, reason: string) => {
  recorded.push([token, reason]);
  return 'failed';
};

beforeAll(async () => {
  connection = await Connection.connect({ address });
  client = new Client({ connection, namespace });
  activityConnection = await NativeConnection.connect({ address });
  activities = await Worker.create({
    connection: activityConnection,
    namespace,
    taskQueue: `${taskQueue}-planning-activities-v1`,
    activities: {
      generatePlanDraft: activity('ready'),
      runBaselineCheck: activity('completed'),
      failPlanDraft: failed,
      failBaselineCheck: failed,
    },
  });
  serving = activities.run();
  stopNative = await startNativeWorkflows(taskQueue, address, namespace);
}, 180000);

afterAll(async () => {
  await stopNative?.();
  activities?.shutdown();
  await serving;
  await activityConnection?.close();
  await connection?.close();
});

describe('native Temporal workflow compatibility', () => {
  it('drains a pending TypeScript activity from its original queue after cutover', async () => {
    const queue = 'pending-cutover-' + randomUUID();
    const legacy = await Worker.create({
      connection: activityConnection,
      namespace,
      taskQueue: queue,
      workflowsPath,
    });
    const db = await createTestDatabase('none');
    const servingLegacy = legacy.run();
    let stopHosted: (() => Promise<void>) | undefined;
    try {
      // An invalid envelope exercises authorization without reading any run data.
      const handle = await client.workflow.start('agentRun', {
        taskQueue: queue,
        workflowId: randomUUID(),
        args: ['unsigned-cutover-fixture'],
        workflowExecutionTimeout: '1 minute',
      });
      await expect
        .poll(
          async () => {
            const { events } = await handle.fetchHistory();
            return events?.find(
              (e) => e.activityTaskScheduledEventAttributes?.activityType?.name === 'startRun',
            )?.activityTaskScheduledEventAttributes?.taskQueue?.name;
          },
          { timeout: 15000 },
        )
        .toBe(queue);
      legacy.shutdown();
      await servingLegacy;
      stopHosted = await startNativeWorkflows(queue, address, namespace, {
        workerDatabaseUrl: pgUrl('aicos_worker', db.name),
        envelopeKey: TEST_ENVELOPE_KEY,
      });
      await expect(handle.result()).rejects.toThrow();
      const { events } = await handle.fetchHistory();
      const scheduled = events?.filter((e) => e.activityTaskScheduledEventAttributes);
      expect(
        scheduled?.map((e) => e.activityTaskScheduledEventAttributes?.activityType?.name),
      ).toEqual(['startRun', 'finishRun']);
      // Both rejections come from the native activity, including the old-queue startRun.
      const failed = events?.filter((e) => e.activityTaskFailedEventAttributes);
      expect(
        failed?.map((e) => e.activityTaskFailedEventAttributes?.scheduledEventId?.toString()),
      ).toEqual(scheduled?.map((e) => e.eventId?.toString()));
      expect(
        failed?.map(
          (e) => e.activityTaskFailedEventAttributes?.failure?.applicationFailureInfo?.type,
        ),
      ).toEqual(['EnvelopeRejected', 'EnvelopeRejected']);
    } finally {
      if (legacy.getState() === 'RUNNING') legacy.shutdown();
      await servingLegacy;
      await stopHosted?.();
      await db.drop();
    }
  }, 120000);

  it.each([
    ['planDraft', 'ready', 'generatePlanDraft', 'failPlanDraft', 143, 'RunNotFound'],
    ['baselineCheck', 'completed', 'runBaselineCheck', 'failBaselineCheck', 503, 'CheckNotFound'],
  ] as const)(
    '%s preserves the activity contracts on a live server',
    async (name, success, primary, recorder, timeout, missing) => {
      for (const shouldFail of [false, true]) {
        const token = (shouldFail ? 'refused-' : 'valid-') + randomUUID();
        const handle = await client.workflow.start(name, {
          taskQueue,
          workflowId: randomUUID(),
          args: [token, 82.5],
          workflowExecutionTimeout: '10 minutes',
        });
        expect(await handle.result()).toBe(shouldFail ? 'failed' : success);
        const h = await handle.fetchHistory();
        const scheduled = (h.events ?? []).flatMap(
          (e) => e.activityTaskScheduledEventAttributes ?? [],
        );
        expect(scheduled.map((a) => a.activityType?.name)).toEqual(
          shouldFail ? [primary, recorder] : [primary],
        );
        expect(Number(scheduled[0]?.startToCloseTimeout?.seconds)).toBe(timeout);
        expect(scheduled[0]?.retryPolicy?.maximumAttempts).toBe(1);
        if (shouldFail) {
          expect(recorded).toContainEqual([token, 'fixture activity refused']);
          expect(Number(scheduled[1]?.startToCloseTimeout?.seconds)).toBe(60);
          expect(scheduled[1]?.retryPolicy?.maximumAttempts).toBe(5);
          expect(scheduled[1]?.retryPolicy?.nonRetryableErrorTypes).toEqual([
            'EnvelopeRejected',
            missing,
          ]);
        }
      }
    },
    90000,
  );

  it('replays the original successful and failed TypeScript histories', async () => {
    const fixture = resolve('tests/fixtures/histories');
    const files = (await readdir(fixture))
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => resolve(fixture, name));
    const binary = process.env.AICOS_WORKFLOW_REPLAY_BIN;
    const child = spawn(
      binary || 'cargo',
      binary
        ? files
        : ['run', '--quiet', '--locked', '--bin', 'aicos-workflow-replay', '--', ...files],
      { stdio: ['ignore', 'ignore', 'inherit'] },
    );
    expect((await once(child, 'exit'))[0]).toBe(0);
  }, 180000);
});
