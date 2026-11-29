import {
  DomainError,
  poolWorkerVersionStatus,
  PRIVATE_WORKER_REQUIRED,
  type PoolWorkerVersionStatus,
} from '@aicos/domain';

/**
 * ADR-0123: what the pool's last heartbeat says about the private worker that sent it, before a
 * run is created. Only an online, active pool is judged on its version: a revoked or offline pool
 * already blocks for that reason, and a stale heartbeat says nothing about the worker that would
 * lease the job. The observation is of one worker only (during a rolling upgrade another one may
 * lease the job), so the job-time refusal of an old worker stays authoritative; this only stops a
 * start the platform already knows would fail.
 */
export function poolVersionFields(lastVersion: string | null): {
  lastVersion: string | null;
  versionStatus: PoolWorkerVersionStatus;
  requiredVersion: string;
} {
  return {
    lastVersion,
    versionStatus: poolWorkerVersionStatus(lastVersion),
    requiredVersion: PRIVATE_WORKER_REQUIRED,
  };
}

export type PoolVersionReason =
  | { code: 'pool_worker_outdated'; blocking: true; message: string; error: DomainError }
  | { code: 'pool_worker_version_unknown'; blocking: false; message: string };

export function poolVersionReason(pool: {
  name: string;
  status: 'active' | 'revoked';
  online: boolean;
  lastVersion: string | null;
  versionStatus: PoolWorkerVersionStatus;
}): PoolVersionReason | null {
  if (pool.status !== 'active' || !pool.online || pool.versionStatus === 'compatible') return null;
  if (pool.versionStatus === 'outdated') {
    const message = `The private worker that last connected to ${pool.name} reported ${pool.lastVersion}, which is older than ${PRIVATE_WORKER_REQUIRED} and cannot enforce a run's output allowance, so the run would fail before any model call. Upgrade every worker of the pool to ${PRIVATE_WORKER_REQUIRED} or later and restart it; its next heartbeat clears this.`;
    return {
      code: 'pool_worker_outdated',
      blocking: true,
      message,
      error: new DomainError('pool_worker_outdated', message),
    };
  }
  return {
    code: 'pool_worker_version_unknown',
    blocking: false,
    message: `The private worker that last connected to ${pool.name} reported ${
      pool.lastVersion ?? 'no version'
    }, which is not a recognized release, so its compatibility is not known before it takes a job. It needs ${PRIVATE_WORKER_REQUIRED} or later; an older worker refuses the job before any model call.`,
  };
}
