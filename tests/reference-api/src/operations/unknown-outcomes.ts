import type { Transaction } from 'kysely';
import { LIVE_RUN_STATES, type DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;

/**
 * Live task runs whose current outcome check is `unknown` (ADR-0093, ADR-0104): the execution
 * service was unreachable or had no history of the run's workflow at the latest check. One row
 * per run (a check is one row per run, ADR-0093), so rechecks update the item rather than add
 * one. Derived on every read: a healthy observation (`watching`), recovery, the run ending by
 * itself (the worker, the reconciler) or an owner's closure (`abandoned`) removes it. RLS
 * applies. Reading it changes nothing: no cancellation, no closure, no check.
 */
export async function unknownOutcomes(trx: Trx) {
  const rows = await trx
    .selectFrom('agent_runs as r')
    .innerJoin('run_outcome_checks as c', (j) =>
      j.onRef('c.tenant_id', '=', 'r.tenant_id').onRef('c.run_id', '=', 'r.id'),
    )
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.tenant_id', '=', 'r.tenant_id').onRef('t.id', '=', 'r.task_id'),
    )
    .select([
      'r.id',
      'r.company_id',
      'r.project_id',
      'r.task_id',
      'r.created_at',
      'r.cancel_requested_at',
      't.title',
      'c.workflow_status',
      'c.unknown_since',
      'c.last_checked_at',
      'c.checks',
      'c.revision',
    ])
    .where('r.state', 'in', [...LIVE_RUN_STATES])
    .where('c.state', '=', 'unknown')
    .orderBy('r.id')
    .execute();
  // Only these two observations are unknown outcomes (ADR-0093); anything else is not listed.
  return rows.flatMap((r) => {
    const status = r.workflow_status;
    return status === 'NOT_FOUND' || status === 'UNREACHABLE'
      ? [{ ...r, workflow_status: status as 'NOT_FOUND' | 'UNREACHABLE' }]
      : [];
  });
}
