import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
const namespace = process.env.TEMPORAL_NAMESPACE ?? 'aicos';
const taskQueue = 'native-workflows-' + randomUUID();
let processHandle: ChildProcess;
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
    taskQueue,
    activities: {
      generatePlanDraft: activity('ready'),
      runBaselineCheck: activity('completed'),
      failPlanDraft: failed,
      failBaselineCheck: failed,
    },
  });
  serving = activities.run();
  const binary = process.env.AICOS_WORKFLOW_WORKER_BIN;
  processHandle = spawn(
    binary || 'cargo',
    binary
      ? [taskQueue]
      : ['run', '--quiet', '--locked', '--bin', 'aicos-workflow-worker', '--', taskQueue],
    {
      stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...process.env, TEMPORAL_ADDRESS: address, TEMPORAL_NAMESPACE: namespace },
    },
  );
  await once(processHandle, 'spawn');
  let ready = '';
  for await (const chunk of processHandle.stdout!) {
    ready += String(chunk);
    if (ready.includes('workflow worker ready')) return;
  }
  throw Error('Rust workflow worker exited before initialization');
}, 180000);

afterAll(async () => {
  if (processHandle?.pid && processHandle.exitCode === null && processHandle.signalCode === null) {
    const ended = once(processHandle, 'exit');
    processHandle.kill('SIGTERM');
    await ended;
  }
  activities?.shutdown();
  await serving;
  await activityConnection?.close();
  await connection?.close();
});

describe('native Temporal workflow compatibility', () => {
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
    const files = ['baselineCheck', 'planDraft'].flatMap((w) =>
      ['success', 'failure'].map((s) => resolve(fixture, w + '-typescript-' + s + '.json')),
    );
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
