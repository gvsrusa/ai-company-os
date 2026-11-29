import type { Transaction } from 'kysely';
import type { RunOutcome } from '@aicos/domain';
import type { DB } from './schema.js';

/** A run in one of these states has not recorded its outcome yet. */
export const LIVE_RUN_STATES = ['queued', 'running'] as const;

export interface RunEnding {
  state: 'succeeded' | 'failed' | 'cancelled';
  outcome: RunOutcome;
  failureReason: string | null;
  /** Worker only: the final usage (the API role may not write it, so recovery keeps the last). */
  usage?: string;
  /** Worker only: the agent's output. */
  output?: string | null;
}

/**
 * The one conditional terminal write of a run (ADR-0093), shared by the worker's normal
 * finalization and the API's outcome recovery: the run ends only while it is still queued or
 * running. The row lock serialises concurrent writers; whoever loses sees no row (null) and must
 * write nothing else (no terminal event, no task move, no audit), so a run gets exactly one
 * outcome and one terminal event.
 */
export async function endRunOnce(trx: Transaction<DB>, runId: string, end: RunEnding) {
  return (
    (await trx
      .updateTable('agent_runs')
      .set({
        state: end.state,
        outcome: end.outcome,
        failure_reason: end.failureReason ? end.failureReason.slice(0, 2000) : null,
        ended_at: new Date(),
        ...(end.usage !== undefined ? { usage: end.usage } : {}),
        ...(end.output !== undefined ? { output: end.output } : {}),
      })
      .where('id', '=', runId)
      .where('state', 'in', [...LIVE_RUN_STATES])
      .returning(['id', 'company_id', 'task_id', 'agent_id', 'created_at', 'usage'])
      .executeTakeFirst()) ?? null
  );
}
