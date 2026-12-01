import { Connection } from '@temporalio/client';
import { setTimeout as pause } from 'node:timers/promises';
import { startNativePollers } from '../../apps/worker/src/native-workflows.js';

/** Start the Rust workflow poller before exercising API dispatch on a test's isolated queue. */
export async function startNativeWorkflows(
  taskQueue: string,
  address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233',
  namespace = 'aicos',
  hosted?: {
    workerDatabaseUrl: string;
    transportEnv?: Record<string, string>;
    onOutput?: (line: string) => void;
    scriptedPlanning?: boolean;
    envelopeKey: string;
    planningTaskQueue?: string;
    poolPickupSeconds?: number;
    modelTransport?: { ollamaUrl: string; allowLoopbackEndpoints: boolean };
    modelTimeoutMs?: number;
    scriptedRepository?: boolean;
  },
): Promise<() => Promise<void>> {
  const binary = process.env.AICOS_WORKFLOW_WORKER_BIN;
  const args = hosted ? ['--hosted'] : [taskQueue];
  const worker = await startNativePollers(
    binary || 'cargo',
    binary ? args : ['run', '--locked', '--quiet', '--bin', 'aicos-workflow-worker', '--', ...args],
    {
      ...process.env,
      NODE_ENV: 'test',
      TEMPORAL_ADDRESS: address,
      TEMPORAL_NAMESPACE: namespace,
      ...(hosted
        ? {
            ...hosted.transportEnv,
            TEMPORAL_TASK_QUEUE: taskQueue,
            WORKER_HEALTH_PORT: '0',
            RELAY_DATABASE_URL: '',
            TEMPORAL_LEDGER_TASK_QUEUE: `${taskQueue}-ledger-v1`,
            TEMPORAL_PLANNING_TASK_QUEUE: hosted.planningTaskQueue ?? '',
            WORKER_DATABASE_URL: hosted.workerDatabaseUrl,
            WORKER_POOLS_ENABLED: 'true',
            AICOS_TEST_SCRIPTED_PLANNING: String(hosted.scriptedPlanning ?? false),
            AICOS_TEST_SCRIPTED_MODEL: String(
              !hosted.modelTransport && process.env.AICOS_TEST_NATIVE_MODELS !== 'true',
            ),
            AICOS_TEST_SCRIPTED_REPOSITORY: String(Boolean(hosted.scriptedRepository)),
            AICOS_TEST_MODEL_TIMEOUT_MS: String(hosted.modelTimeoutMs ?? 150000),
            ...(hosted.modelTransport
              ? {
                  OLLAMA_URL: hosted.modelTransport.ollamaUrl,
                  ALLOW_LOOPBACK_MODEL_ENDPOINTS: String(
                    hosted.modelTransport.allowLoopbackEndpoints,
                  ),
                }
              : {}),
            AICOS_TEST_POOL_PICKUP_SECONDS: String(hosted.poolPickupSeconds ?? 120),
            WORKER_ENVELOPE_KEY: hosted.envelopeKey,
          }
        : { AICOS_TEST_WORKFLOWS_ONLY: 'true' }),
    },
    hosted?.onOutput,
  );
  // Temporal can accept the worker connection before its first workflow poll reaches the
  // matching service. Wait until API clients can observe its ledger worker as online.
  if (hosted) {
    const connection = await Connection.connect({ address });
    try {
      const until = Date.now() + 30000;
      for (;;) {
        const reply = await connection.workflowService.describeTaskQueue({
          namespace,
          taskQueue: { name: `${taskQueue}-ledger-v1`, kind: 1 },
          taskQueueType: 1,
        });
        if (reply.pollers?.length) break;
        if (Date.now() >= until) throw Error('the native ledger worker did not begin polling');
        await pause(100);
      }
    } catch (error) {
      await worker.stop();
      throw error;
    } finally {
      await connection.close();
    }
  }
  return worker.stop;
}
