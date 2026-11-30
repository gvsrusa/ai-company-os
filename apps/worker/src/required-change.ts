import { sql, type Transaction } from 'kysely';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import type { DB } from '@aicos/database';

/**
 * ADR-0179: "Repository change required". A run started with the choice must leave a net change
 * in its repository, judged on the recorded tree the publication would be made from (the base
 * commit plus the final content of every recorded path), never on whether the agent wrote:
 * nothing written, every write reverted to the base bytes, or a deletion of a path the base does
 * not hold is no change. Decided at the publication, before any test or repository write, and
 * recorded once per publication attempt (REPOSITORY_CHANGE_MISSING at its sequence + 1) so a
 * retried activity returns the recorded decision.
 *
 * The first empty final answer gets one correction while the run still has a model step and a
 * tool call left (the workflow says so; the deadline and every budget stay the run's own). Empty
 * again, or with no allowance left, the run fails with the agent's explanation instead of going
 * to review.
 */

/** What REPOSITORY_CHANGE_MISSING records. */
export type ChangeMissing = {
  /** The workspace revision of the recorded tree (the base commit plus the final paths). */
  revision: string;
  baseSha: string;
  /** Recorded writes, edits and deletions (inherited files included). */
  operations: number;
  /** Distinct paths those operations touched. */
  paths: number;
  /** `offered`: the run's one correction goes back to the agent; `none`: the run fails. */
  correction: 'offered' | 'none';
  /** A correction was offered earlier in this run (this is the second empty answer). */
  afterCorrection?: true;
};

export type ChangeFacts = Pick<ChangeMissing, 'revision' | 'baseSha' | 'operations' | 'paths'>;

/** The workflow's view of the decision. */
export interface Unchanged {
  /** The correction message for the agent; null when the run fails. */
  correction: string | null;
  /** The run's failure reason (when it fails). */
  reason: string;
}

type Trx = Transaction<DB>;
type EmitAt = (
  seq: number,
  type: 'REPOSITORY_CHANGE_MISSING',
  payload: Record<string, unknown>,
) => Promise<void>;

/** The decision recorded at `seq` (the publication's sequence + 1), or null. */
export async function changeMissingAt(
  trx: Trx,
  env: WorkEnvelope,
  seq: number,
): Promise<ChangeMissing | null> {
  const r = await trx
    .selectFrom('run_events')
    .select('payload')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'REPOSITORY_CHANGE_MISSING')
    .where('seq', '=', seq)
    .executeTakeFirst();
  return r ? (r.payload as unknown as ChangeMissing) : null;
}

const what = (m: Pick<ChangeMissing, 'operations' | 'paths'>) =>
  m.operations === 0
    ? 'no file was written, edited or deleted'
    : `the ${m.paths === 1 ? 'one changed path holds' : `${m.paths} changed paths hold`} exactly the base commit's content again (${m.operations} recorded ${m.operations === 1 ? 'operation' : 'operations'})`;

/** The message the agent's one correction carries. */
export const correctionMessage = (m: ChangeMissing) =>
  `repository_change_missing: this task requires a repository change, and your final answer left none: ${what(m)}. Nothing was tested or published, and the task did not go to review. Make the change the task asks for with the workspace tools (a write, edit or deletion that stays), then give your final answer. If you finish again without a change, the run fails and your answer is shown to the person who started it. This is your one correction; the run's remaining limits and deadline still apply.`;

/** The run's failure reason. */
export const missingReason = (m: ChangeMissing) =>
  `repository_change_missing: the run requires a repository change, and its final files hold no net change against base commit ${m.baseSha.slice(0, 12)}: ${what(m)}${m.afterCorrection ? ', again after its one correction' : '; no model step or tool call remained for a correction'}. Nothing was tested or published, and the task did not go to review.`;

export const unchangedOutcome = (m: ChangeMissing): Unchanged => ({
  correction: m.correction === 'offered' ? correctionMessage(m) : null,
  reason: missingReason(m),
});

/**
 * Records the decision for the publication at `seq` (event at `seq + 1`): the correction is
 * offered only when the workflow says allowance remains (`correct`) and none was offered before
 * in this run. A retry of the same attempt returns what was recorded.
 */
export async function recordChangeMissing(
  trx: Trx,
  env: WorkEnvelope,
  seq: number,
  facts: ChangeFacts,
  correct: boolean,
  emit: EmitAt,
): Promise<Unchanged> {
  const recorded = await changeMissingAt(trx, env, seq + 1);
  if (recorded) return unchangedOutcome(recorded);
  const earlier = await trx
    .selectFrom('run_events')
    .select('seq')
    .where('run_id', '=', env.runId)
    .where('type', '=', 'REPOSITORY_CHANGE_MISSING')
    .where(sql<boolean>`payload->>'correction' = 'offered'`)
    .executeTakeFirst();
  const m: ChangeMissing = {
    ...facts,
    correction: correct && !earlier ? 'offered' : 'none',
    ...(earlier ? { afterCorrection: true as const } : {}),
  };
  await emit(seq + 1, 'REPOSITORY_CHANGE_MISSING', m);
  return unchangedOutcome(m);
}
