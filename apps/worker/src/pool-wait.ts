import { ApplicationFailure } from '@temporalio/common';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';

/**
 * ADR-0129: why no private worker took a pool job within the pickup window. A worker of a
 * known-old release passes over a model step that carries an output allowance (the lease
 * claim skips it, no attempt is used); when one did, the run fails as `pool_worker_outdated`
 * with the version it reported, not as an offline pool. Either way nothing was leased, so no
 * model call was made and nothing was charged.
 */
export function poolPickupFailure(
  job: { passed_over_version?: string | null },
  pickupSeconds: number,
): ApplicationFailure {
  if (job.passed_over_version)
    return ApplicationFailure.nonRetryable(
      `pool_worker_outdated: no private worker of the pool at ${PRIVATE_WORKER_REQUIRED} or later took the model step within ${pickupSeconds} seconds; a worker on ${job.passed_over_version} passed it over because it cannot enforce the run's output allowance, so no model call was made. Upgrade every worker of the pool to ${PRIVATE_WORKER_REQUIRED} or later`,
      'PoolWorkerOutdated',
    );
  return ApplicationFailure.nonRetryable(
    `pool_offline: no private worker of the pool leased the work within ${pickupSeconds} seconds`,
    'PoolOffline',
  );
}
