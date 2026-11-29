import {
  historyConnection,
  readExecutionHistory,
  type ExecutionHistory,
} from '../../apps/worker/src/history.js';

/**
 * ADR-0142: the supported way for suites to retrieve a workflow's history for replay — bounded
 * pages at the default 4 MiB receive limit, the run pinned, order and continuity verified —
 * instead of the SDK's single-shot fetch (which needs a raised receive limit for long private
 * runs).
 */
export async function fetchHistory(
  workflowId: string,
  opts: { namespace?: string; runId?: string } = {},
): Promise<ExecutionHistory['history']> {
  const c = await historyConnection({ address: process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233' });
  try {
    return (
      await readExecutionHistory(c.workflowService, {
        namespace: opts.namespace ?? 'aicos',
        workflowId,
        ...(opts.runId ? { runId: opts.runId } : {}),
      })
    ).history;
  } finally {
    await c.close();
  }
}
