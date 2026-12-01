import { Client, Connection } from '@temporalio/client';
import { randomUUID } from 'node:crypto';
import { signEnvelope } from '@aicos/agent-runtime';
import { pgUrl, TEST_ENVELOPE_KEY } from './env.js';
import { startNativeWorkflows } from './native-workflows.js';

/** Run a single tool on a real Rust poller, with the same signed run scope used by API dispatch. */
export async function startNativeTools(database: string) {
  const taskQueue = `tools-${randomUUID()}`;
  const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
  const connection = await Connection.connect({ address });
  let stop: () => Promise<void>;
  try {
    stop = await startNativeWorkflows(taskQueue, address, 'aicos', {
      workerDatabaseUrl: pgUrl('aicos_worker', database),
      envelopeKey: TEST_ENVELOPE_KEY,
    });
  } catch (error) {
    await connection.close();
    throw error;
  }
  const client = new Client({ connection, namespace: 'aicos' });
  function execute(input: {
    token: string;
    seq: number;
    call: { name: string; arguments: Record<string, unknown> };
    effectiveTools: string[];
  }) {
    return client.activity.execute<{ allowed: boolean; content: string }>('runTool', {
      id: randomUUID(),
      taskQueue: `${taskQueue}-repository-activities-v1`,
      args: [input],
      scheduleToCloseTimeout: '25 seconds',
      startToCloseTimeout: '20 seconds',
      retry: { maximumAttempts: 1 },
    });
  }
  return {
    execute,
    async call(
      tenantId: string,
      runId: string,
      seq: number,
      name: string,
      args: Record<string, unknown>,
    ) {
      const token = signEnvelope(
        { tenantId, runId, exp: Math.floor(Date.now() / 1000) + 180 },
        TEST_ENVELOPE_KEY,
      );
      return execute({ token, seq, call: { name, arguments: args }, effectiveTools: [] });
    },
    async stop() {
      try {
        await stop();
      } finally {
        await connection.close();
      }
    },
  };
}
