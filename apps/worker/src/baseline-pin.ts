import { ApplicationFailure } from '@temporalio/common';
import type { Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';
import { ProviderError } from '@aicos/integrations';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import { runFileStart, type FileStart } from './file-start.js';

type Trx = Transaction<Schema>;

/**
 * ADR-0128: the tested baseline a run was started from (pinned at authorization). ADR-0161: or
 * the recorded base commit of the attempt whose files the run starts from (`fileStart`); the
 * run prepares exactly that commit the same way.
 */
export type BaselinePin =
  | { checkId: string; sha: string; fileStart?: undefined }
  | { checkId: null; sha: string; fileStart: FileStart };

/** The run's pinned start commit, or null for a run started without one. */
export async function runBaselinePin(trx: Trx, env: WorkEnvelope): Promise<BaselinePin | null> {
  const r = await trx
    .selectFrom('agent_runs')
    .select(['baseline_check_id', 'baseline_sha'])
    .where('id', '=', env.runId)
    .executeTakeFirst();
  if (r?.baseline_check_id && r.baseline_sha)
    return { checkId: r.baseline_check_id, sha: r.baseline_sha };
  const start = await runFileStart(trx, env.runId);
  return start ? { checkId: null, sha: start.baseSha, fileStart: start } : null;
}

/**
 * The pinned commit could not be downloaded: the run stops at preparation, before its first model
 * call, and never falls back to the branch head. A transient provider failure is retried.
 */
export function baselineFailure(pin: BaselinePin) {
  return (e: unknown): never => {
    if (e instanceof ProviderError && e.transient)
      throw ApplicationFailure.retryable(e.message, 'ProviderUnavailable');
    const why = e instanceof Error ? e.message : 'download failed';
    throw ApplicationFailure.nonRetryable(
      pin.fileStart
        ? `the base commit ${pin.sha.slice(0, 12)} of the attempt this run starts from could not be prepared (${why}); no model was called. Start a clean run instead`
        : `the tested baseline ${pin.sha.slice(0, 12)} could not be prepared (${why}); no model was called. Start again without the tested baseline, or check the current head`,
      'BaselineUnavailable',
    );
  };
}

/** What WORKSPACE_PREPARED records for a run started from a pinned commit. */
export const baselinePayload = (pin: BaselinePin) =>
  pin.fileStart
    ? {
        startsFrom: {
          runId: pin.fileStart.sourceRunId,
          terminalSeq: pin.fileStart.terminalSeq,
          baseSha: pin.sha,
          manifestDigest: pin.fileStart.manifestDigest,
          files: pin.fileStart.files,
        },
      }
    : { testedBaseline: { checkId: pin.checkId, sha: pin.sha } };
