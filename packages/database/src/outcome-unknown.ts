import type { Transaction } from 'kysely';
import type { DB } from './schema.js';
import { LIVE_RUN_STATES } from './run-terminal.js';

/**
 * ADR-0134: the outbox event the run outcome reconciler emits, in the transaction of a run's
 * second consecutive unknown observation, once per uninterrupted unknown period.
 */
export const RUN_OUTCOME_UNKNOWN_PERSISTED = 'RunOutcomeUnknownPersisted';

/** ADR-0134: an unknown period is persistent from its second consecutive unknown observation. */
export const PERSISTENT_UNKNOWN_STREAK = 2;

/** The push episode of one unknown period (`push_deliveries` CHECK, migration 0121). */
export const outcomeUnknownEpisode = (periodId: string) => `outcome_unknown:${periodId}`;

/**
 * The persistent unknown period a live run is in now, or null: its check is `unknown`, with an
 * unknown period seen at least twice in a row (`unknown_streak`, migration 0121), and the run is
 * still live. A healthy observation, a recovery, the run ending by itself or an owner's closure
 * ends the period, so a planner or a sender reading it later gets null (or another period's
 * episode). RLS applies; this reads only.
 */
export async function persistentUnknownOutcome(trx: Transaction<DB>, runId: string) {
  const c = await trx
    .selectFrom('run_outcome_checks as c')
    .innerJoin('agent_runs as r', (j) =>
      j.onRef('r.tenant_id', '=', 'c.tenant_id').onRef('r.id', '=', 'c.run_id'),
    )
    .select(['c.run_id', 'c.company_id', 'c.unknown_episode', 'c.unknown_streak'])
    .where('c.run_id', '=', runId)
    .where('c.state', '=', 'unknown')
    .where('c.workflow_status', 'in', ['NOT_FOUND', 'UNREACHABLE'])
    .where('c.unknown_streak', '>=', PERSISTENT_UNKNOWN_STREAK)
    .where('r.state', 'in', [...LIVE_RUN_STATES])
    .executeTakeFirst();
  if (!c?.unknown_episode) return null;
  return {
    runId: c.run_id,
    companyId: c.company_id,
    episode: outcomeUnknownEpisode(c.unknown_episode),
  };
}
