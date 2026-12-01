import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { Connection, Client } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { signedActivity } from './signed-activity-workflow.js';

export async function signedActivities(activityQueue: string) {
  const address = process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233';
  const namespace = 'aicos';
  const taskQueue = 'signed-activity-fixture-' + randomUUID();
  const connection = await Connection.connect({ address });
  const native = await NativeConnection.connect({ address });
  const client = new Client({ connection, namespace });
  const worker = await Worker.create({
    connection: native,
    namespace,
    taskQueue,
    workflowsPath: resolve('tests/support/signed-activity-workflow.ts'),
  });
  const running = worker.run();
  return {
    run(name: Parameters<typeof signedActivity>[1], ...args: string[]) {
      return client.workflow.execute<typeof signedActivity>('signedActivity', {
        taskQueue,
        workflowId: randomUUID(),
        args: [activityQueue, name, args],
      });
    },
    async close() {
      worker.shutdown();
      await running;
      await native.close();
      await connection.close();
    },
  };
}
