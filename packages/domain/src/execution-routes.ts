/**
 * Spend-ledger task queue (ADR-0081). Work that must reserve every paid model call before sending
 * it (every new task run and planning run) is started on a Temporal task queue that only workers
 * built with the spend ledger poll. Older workers poll only the base queue, so they never receive
 * it; they keep draining the work already started there.
 */
export type ExecutionRoute = 'legacy' | 'ledger';

/** The queue suffix of ledger-route work; bump it when a new capability must be fenced. */
export const SPEND_LEDGER_QUEUE_SUFFIX = '-ledger-v1';

/** The ledger-route queue: explicitly configured, else derived from the base queue. */
export function spendLedgerTaskQueue(
  baseQueue: string,
  configured?: string,
  planningQueue?: string,
): string {
  const q = configured?.trim() ? configured.trim() : `${baseQueue}${SPEND_LEDGER_QUEUE_SUFFIX}`;
  if (q === baseQueue)
    throw new Error('the spend-ledger task queue must differ from the base task queue');
  if (planningQueue === baseQueue || planningQueue === q)
    throw new Error('the native planning queue must differ from the base and spend-ledger queues');
  return q;
}

/** The queue a run or planning run with this persisted route is started on. */
export function taskQueueFor(
  route: ExecutionRoute,
  queues: { base: string; ledger: string },
): string {
  return route === 'ledger' ? queues.ledger : queues.base;
}
