import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker, type State } from '@temporalio/worker';
import { spendLedgerTaskQueue } from '@aicos/domain';
import type { TemporalTls } from '@aicos/integrations';
import { createActivities, type Deps } from './activities.js';
import { createPlanningActivities } from './planning.js';
import { createBaselineActivities } from './baseline.js';

export const workflowsPath = fileURLToPath(
  new URL(import.meta.url.endsWith('.ts') ? './workflows.ts' : './workflows.js', import.meta.url),
);

/** The worker's pollers as one unit: both queues run, stop and report together. */
export interface WorkerGroup {
  run(): Promise<void>;
  shutdown(): void;
  /** RUNNING only while every poller is running; otherwise the first one that is not. */
  getState(): State;
  /** The queues polled: the base queue (draining older work) and the spend-ledger queue. */
  readonly taskQueues: readonly string[];
}

/**
 * The platform worker (ADR-0081): one Temporal worker per task queue on one connection, with the
 * same workflows and activities. It polls the spend-ledger queue, where the API starts all new
 * task runs and planning runs, and the base queue, to finish work older API processes started
 * there. Every activity reserves paid calls in the spend ledger (ADR-0069) whatever its queue.
 */
export async function createWorker(opts: {
  address: string;
  namespace: string;
  /** Base queue (TEMPORAL_TASK_QUEUE). */
  taskQueue: string;
  /** Spend-ledger queue; derived from the base queue when absent. */
  ledgerTaskQueue?: string;
  /** The Rust workflow worker owns workflow tasks on this dedicated queue. */
  planningTaskQueue?: string;
  deps: Deps;
  /** Temporal TLS/mTLS (ADR-0035); null or absent = plain connection. */
  tls?: TemporalTls | null;
}): Promise<{ worker: WorkerGroup; connection: NativeConnection }> {
  const taskQueues = [
    opts.taskQueue,
    spendLedgerTaskQueue(opts.taskQueue, opts.ledgerTaskQueue, opts.planningTaskQueue),
  ];
  if (opts.planningTaskQueue) taskQueues.push(opts.planningTaskQueue);
  const connection = await NativeConnection.connect({
    address: opts.address,
    tls: opts.tls ?? null,
  });
  const planningActivities = {
    ...createPlanningActivities(opts.deps),
    ...createBaselineActivities(opts.deps),
  };
  const activities = { ...createActivities(opts.deps), ...planningActivities };
  const workers = await Promise.all(
    taskQueues.map((taskQueue) =>
      Worker.create({
        connection,
        namespace: opts.namespace,
        taskQueue,
        ...(taskQueue === opts.planningTaskQueue
          ? { activities: planningActivities }
          : { workflowsPath, activities }),
        maxConcurrentActivityTaskExecutions: 8,
        shutdownGraceTime: '10 seconds',
      }),
    ),
  );
  const group: WorkerGroup = {
    taskQueues,
    async run() {
      // One poller failing stops the other, so the process never half-serves the queues.
      const runs = workers.map((w) =>
        w.run().catch((e: unknown) => {
          for (const o of workers) if (o.getState() === 'RUNNING') o.shutdown();
          throw e;
        }),
      );
      const results = await Promise.allSettled(runs);
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
    },
    shutdown() {
      for (const w of workers) if (w.getState() === 'RUNNING') w.shutdown();
    },
    getState() {
      return workers.map((w) => w.getState()).find((s) => s !== 'RUNNING') ?? 'RUNNING';
    },
  };
  return { worker: group, connection };
}
