import { ApplicationFailure } from '@temporalio/common';
import type { Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';
import { ProviderError } from '@aicos/integrations';
import type { WorkEnvelope } from '@aicos/agent-runtime';

type Trx = Transaction<Schema>;

/** ADR-0128: the tested baseline a run was started from (pinned at authorization). */
export interface BaselinePin {
  checkId: string;
  sha: string;
}

/** The run's pinned baseline, or null for a run started without one. */
export async function runBaselinePin(trx: Trx, env: WorkEnvelope): Promise<BaselinePin | null> {
  const r = await trx
    .selectFrom('agent_runs')
    .select(['baseline_check_id', 'baseline_sha'])
    .where('id', '=', env.runId)
    .executeTakeFirst();
  return r?.baseline_check_id && r.baseline_sha
    ? { checkId: r.baseline_check_id, sha: r.baseline_sha }
    : null;
}

/**
 * The pinned commit could not be downloaded: the run stops at preparation, before its first model
 * call, and never falls back to the branch head. A transient provider failure is retried.
 */
export function baselineFailure(pin: BaselinePin) {
  return (e: unknown): never => {
    if (e instanceof ProviderError && e.transient)
      throw ApplicationFailure.retryable(e.message, 'ProviderUnavailable');
    throw ApplicationFailure.nonRetryable(
      `the tested baseline ${pin.sha.slice(0, 12)} could not be prepared (${e instanceof Error ? e.message : 'download failed'}); no model was called. Start again without the tested baseline, or check the current head`,
      'BaselineUnavailable',
    );
  };
}

/** What WORKSPACE_PREPARED records for a run started from a tested baseline. */
export const baselinePayload = (pin: BaselinePin) => ({
  testedBaseline: { checkId: pin.checkId, sha: pin.sha },
});
