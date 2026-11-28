import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import type { TemporalTls } from '@aicos/integrations';
import { createActivities, type Deps } from './activities.js';
import { createPlanningActivities } from './planning.js';

export const workflowsPath = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './workflows.ts' : './workflows.js', import.meta.url),
);

export async function createWorker(opts: {
  address: string;
  namespace: string;
  taskQueue: string;
  deps: Deps;
  /** Temporal TLS/mTLS (ADR-0035); null or absent = plain connection. */
  tls?: TemporalTls | null;
}): Promise<{ worker: Worker; connection: NativeConnection }> {
  const connection = await NativeConnection.connect({
    address: opts.address,
    tls: opts.tls ?? null,
  });
  const worker = await Worker.create({
    connection,
    namespace: opts.namespace,
    taskQueue: opts.taskQueue,
    workflowsPath,
    activities: { ...createActivities(opts.deps), ...createPlanningActivities(opts.deps) },
    maxConcurrentActivityTaskExecutions: 8,
    shutdownGraceTime: '10 seconds',
  });
  return { worker, connection };
}
