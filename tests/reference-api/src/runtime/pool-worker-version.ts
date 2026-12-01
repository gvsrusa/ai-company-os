import { sql, type Kysely, type Transaction } from 'kysely';
import {
  DomainError,
  POOL_OFFLINE_AFTER_SECONDS,
  poolWorkerVersionStatus,
  PRIVATE_WORKER_REQUIRED,
  type PoolWorkerVersionStatus,
} from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';

/** ADR-0129: a version the pool's workers reported within the online window. */
export interface OnlineVersion {
  version: string;
  versionStatus: PoolWorkerVersionStatus;
  lastSeenAt: Date;
}

/**
 * ADR-0129: the versions a pool's workers reported (heartbeat or lease) within the online
 * window, most recently seen first. Read under the caller's tenant context (RLS).
 */
export async function onlinePoolVersions(
  trx: Transaction<Schema> | Kysely<Schema>,
  poolIds: readonly string[],
): Promise<Map<string, OnlineVersion[]>> {
  const out = new Map<string, OnlineVersion[]>();
  if (poolIds.length === 0) return out;
  const rows = await trx
    .selectFrom('worker_pool_versions')
    .select(['pool_id', 'version', 'last_seen_at'])
    .where('pool_id', 'in', poolIds)
    .where(
      'last_seen_at',
      '>',
      sql<Date>`now() - make_interval(secs => ${POOL_OFFLINE_AFTER_SECONDS})`,
    )
    .orderBy('last_seen_at', 'desc')
    .orderBy('version')
    .execute();
  for (const r of rows) {
    const list = out.get(r.pool_id) ?? [];
    list.push({
      version: r.version,
      versionStatus: poolWorkerVersionStatus(r.version),
      lastSeenAt: r.last_seen_at,
    });
    out.set(r.pool_id, list);
  }
  return out;
}

/**
 * ADR-0123, ADR-0129: what the pool's workers say about compatibility. With versions seen in the
 * online window, the pool is `compatible` when at least one of them is (model steps are leased
 * only by a worker that is not of a known-old release), `outdated` when every one is a known-old
 * release, and `unknown` otherwise. Without any (offline, or never connected), the last heartbeat
 * is the only observation. No single heartbeat is taken to speak for every worker of the pool.
 */
export function poolVersionStatusOf(
  lastVersion: string | null,
  online: readonly OnlineVersion[],
): PoolWorkerVersionStatus {
  if (online.length === 0) return poolWorkerVersionStatus(lastVersion);
  if (online.some((v) => v.versionStatus === 'compatible')) return 'compatible';
  if (online.every((v) => v.versionStatus === 'outdated')) return 'outdated';
  return 'unknown';
}

export function poolVersionFields(
  lastVersion: string | null,
  online: readonly OnlineVersion[] = [],
): {
  lastVersion: string | null;
  versionStatus: PoolWorkerVersionStatus;
  requiredVersion: string;
} {
  return {
    lastVersion,
    versionStatus: poolVersionStatusOf(lastVersion, online),
    requiredVersion: PRIVATE_WORKER_REQUIRED,
  };
}

export type PoolVersionReason =
  | { code: 'pool_worker_outdated'; blocking: true; message: string; error: DomainError }
  | {
      code: 'pool_worker_version_unknown' | 'pool_worker_versions_mixed';
      blocking: false;
      message: string;
    };

const list = (vs: readonly string[]) => vs.join(', ');

/**
 * Only an online, active pool is judged on its versions: a revoked or offline pool already
 * blocks for that reason. A known-old worker never leases a model step that needs the output
 * allowance (ADR-0129), so a pool with any compatible worker online is not blocked; the
 * job-time refusal of an old worker stays authoritative for versions the platform cannot judge.
 */
export function poolVersionReason(
  pool: {
    name: string;
    status: 'active' | 'revoked';
    online: boolean;
    lastVersion: string | null;
    versionStatus: PoolWorkerVersionStatus;
  },
  online: readonly OnlineVersion[] = [],
): PoolVersionReason | null {
  if (pool.status !== 'active' || !pool.online) return null;
  const old = online.filter((v) => v.versionStatus === 'outdated').map((v) => v.version);
  if (pool.versionStatus === 'compatible') {
    if (old.length === 0) return null;
    return {
      code: 'pool_worker_versions_mixed',
      blocking: false,
      message: `Workers of ${pool.name} on ${list(old)} connected in the last ${POOL_OFFLINE_AFTER_SECONDS} seconds beside a compatible one. Work that needs a newer release (model steps with an output allowance, workspace operations on the run's records, publication) waits for a worker at ${PRIVATE_WORKER_REQUIRED} or later; the older workers take only work they support. Upgrade them so every worker can take any job.`,
    };
  }
  if (pool.versionStatus === 'outdated') {
    const seen = online.length > 0 ? list(old) : (pool.lastVersion ?? '');
    const message = `The private workers that connected to ${pool.name} reported ${seen}, which is older than ${PRIVATE_WORKER_REQUIRED} and cannot enforce a run's output allowance, so no worker would take the run's model step. Upgrade every worker of the pool to ${PRIVATE_WORKER_REQUIRED} or later and restart it; its next heartbeat clears this.`;
    return {
      code: 'pool_worker_outdated',
      blocking: true,
      message,
      error: new DomainError('pool_worker_outdated', message),
    };
  }
  const unknown = online.filter((v) => v.versionStatus === 'unknown').map((v) => v.version);
  return {
    code: 'pool_worker_version_unknown',
    blocking: false,
    message: `The private worker that connected to ${pool.name} reported ${
      unknown.length > 0 ? list(unknown) : (pool.lastVersion ?? 'no version')
    }, which is not a recognized release, so its compatibility is not known before it takes a job. It needs ${PRIVATE_WORKER_REQUIRED} or later; an older worker refuses the job before any model call.`,
  };
}
