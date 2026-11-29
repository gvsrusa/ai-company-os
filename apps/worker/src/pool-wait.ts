import { ApplicationFailure } from '@temporalio/common';
import {
  POOL_JOB_FEATURE_TEXT,
  POOL_JOB_FEATURES,
  POOL_JOB_OPERATION_TEXT,
  poolJobOperation,
  poolJobRelease,
  type PoolJobFeature,
} from '@aicos/domain';

/**
 * ADR-0129, ADR-0132: why no private worker took a pool job within the pickup window. A worker
 * of a known-old release passes over a job whose input carries a feature its release lacks (the
 * lease claim skips it, no attempt is used); when one did, the run fails as
 * `pool_worker_outdated`, naming the waiting operation, the release it needs and the version
 * that passed it over, not as an offline pool. Either way nothing was leased, so the operation
 * never ran (no model call, no test, nothing published).
 */
export function poolPickupFailure(
  job: { passed_over_version?: string | null; operation?: string | null; needs?: string[] | null },
  pickupSeconds: number,
): ApplicationFailure {
  if (job.passed_over_version) {
    const operation = poolJobOperation(job.operation ?? 'model_step');
    const needs = (job.needs ?? (operation === 'model_step' ? ['output_allowance'] : [])).filter(
      (f): f is PoolJobFeature => (POOL_JOB_FEATURES as readonly string[]).includes(f),
    );
    const release = poolJobRelease(needs);
    const why =
      needs.length > 0
        ? needs.map((f) => POOL_JOB_FEATURE_TEXT[f]).join(' and ')
        : 'cannot take it';
    const effect =
      operation === 'model_step'
        ? 'no model call was made'
        : operation === 'publish'
          ? 'nothing was tested or published'
          : operation === 'run_tests'
            ? 'no test ran'
            : 'nothing ran';
    return ApplicationFailure.nonRetryable(
      `pool_worker_outdated: no private worker of the pool at ${release} or later took the ${POOL_JOB_OPERATION_TEXT[operation]} within ${pickupSeconds} seconds; a worker on ${job.passed_over_version} passed it over because it ${why}, so ${effect}. Upgrade every worker of the pool to ${release} or later`,
      'PoolWorkerOutdated',
    );
  }
  return ApplicationFailure.nonRetryable(
    `pool_offline: no private worker of the pool leased the work within ${pickupSeconds} seconds`,
    'PoolOffline',
  );
}
