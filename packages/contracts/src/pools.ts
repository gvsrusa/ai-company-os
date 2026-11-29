import { z } from 'zod';
import {
  POOL_JOB_ERROR_TYPES,
  POOL_JOB_KINDS,
  POOL_JOB_OPERATIONS,
  POOL_LEASE_MAX_WAIT_SECONDS,
  POOL_TOKEN_PATTERN,
} from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';

/** ADR-0123: a reported private worker version against the required release. */
export const PoolWorkerVersionStatus = z
  .enum(['compatible', 'outdated', 'unknown'])
  .meta({ id: 'PoolWorkerVersionStatus' });

/** ADR-0129: one version reported by a pool's workers within the online window. */
export const PoolOnlineVersion = z
  .object({
    version: z.string(),
    versionStatus: PoolWorkerVersionStatus,
    lastSeenAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PoolOnlineVersion' });

/** ADR-0129: an open pool job that waits for a worker able to take it. */
export const PoolWaitingJob = z
  .object({
    jobId: Uuid,
    /** The run the job belongs to (a model step is always a run's job). */
    runId: Uuid.nullable(),
    kind: z.enum(POOL_JOB_KINDS),
    /** ADR-0132: what the job does (a workspace tool's name, or the kind). */
    operation: z.enum(POOL_JOB_OPERATIONS),
    /** ADR-0132: the release a worker needs to take it (`aicos-private-worker/0.5.0`). */
    requiredVersion: z.string(),
    queuedAt: Timestamp,
    /** When a worker of a known-old release last passed it over, and the version it reported. */
    passedOverAt: Timestamp,
    passedOverVersion: z.string(),
  })
  .strict()
  .meta({ id: 'PoolWaitingJob' });

/** Private outbound-only worker pools (RUN-012, ADR-0035; HTTPS job transport ADR-0046). */
export const WorkerPoolCreate = z
  .object({ name: z.string().trim().min(1).max(100) })
  .strict()
  .meta({ id: 'WorkerPoolCreate' });
export const WorkerPool = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    /** The pool's generated queue name (`pool-<uuid>`); an identifier only (ADR-0046). */
    taskQueue: z.string(),
    status: z.enum(['active', 'revoked']),
    /** Seen by a heartbeat within the last 120 seconds. */
    online: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    /** Version string the private worker reported in its last heartbeat. */
    lastVersion: z.string().nullable(),
    /** ADR-0123: `lastVersion` against the required release (unknown when unrecognized). */
    versionStatus: PoolWorkerVersionStatus,
    /**
     * ADR-0129: every version the pool's workers reported within the online window (120 s),
     * most recently seen first. Several entries mean workers on different releases.
     */
    onlineVersions: z.array(PoolOnlineVersion).default([]),
    /**
     * ADR-0129, ADR-0132: open jobs a worker of a known-old release passed over (they carry
     * input only a newer release understands) and that wait for a worker at `requiredVersion` or
     * later. At most 20.
     */
    waitingJobs: z.array(PoolWaitingJob).default([]),
    createdAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'WorkerPool' });
/**
 * The pool token is returned once and stored only as its SHA-256 digest; an idempotent replay
 * of the create answers with `token: null`.
 */
export const WorkerPoolIssued = WorkerPool.extend({ token: z.string().nullable() })
  .strict()
  .meta({ id: 'WorkerPoolIssued' });
export const WorkerPoolList = z
  .object({
    items: z.array(WorkerPool),
    /** False unless the operator set WORKER_POOLS_ENABLED=true: creating a pool is refused. */
    poolsEnabled: z.boolean(),
    /** ADR-0123: the oldest private worker release the platform works with. */
    requiredWorkerVersion: z.string(),
  })
  .strict()
  .meta({ id: 'WorkerPoolList' });
/** Sent by a private worker with `Authorization: Bearer <pool token>`. */
export const WorkerPoolHeartbeat = z
  .object({
    version: z
      .string()
      .regex(/^[A-Za-z0-9._@/+-]{1,100}$/, 'letters, digits and . _ @ / + - (1-100)'),
  })
  .strict()
  .meta({ id: 'WorkerPoolHeartbeat' });
export const WorkerPoolHeartbeatResult = z
  .object({
    poolId: Uuid,
    /** The organization the pool serves; a private worker refuses work for any other. */
    tenantId: Uuid,
    taskQueue: z.string(),
    offlineAfterSeconds: z.number().int(),
  })
  .strict()
  .meta({ id: 'WorkerPoolHeartbeatResult' });
export const PoolToken = z.string().regex(POOL_TOKEN_PATTERN);

const PoolVersion = z
  .string()
  .regex(/^[A-Za-z0-9._@/+-]{1,100}$/, 'letters, digits and . _ @ / + - (1-100)');
const JsonObject = z.record(z.string(), z.unknown());

/** Lease request (Authorization: Bearer <pool token>); long-polls up to `waitSeconds`. */
export const WorkerPoolLease = z
  .object({
    version: PoolVersion,
    waitSeconds: z.number().int().min(0).max(POOL_LEASE_MAX_WAIT_SECONDS).optional(),
  })
  .strict()
  .meta({ id: 'WorkerPoolLease' });
/** One leased job: its input is exactly what one pool activity needs (pool-contract). */
export const WorkerPoolJob = z
  .object({
    jobId: Uuid,
    /** Required on renew, result and fail: a stale lease holder cannot answer. */
    leaseId: Uuid,
    kind: z.enum(POOL_JOB_KINDS),
    input: JsonObject,
    /** 1 to 3: the job is leased again when a lease runs out, at most three times. */
    attempt: z.number().int().min(1).max(3),
    leaseExpiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'WorkerPoolJob' });
export const WorkerPoolJobRenew = z
  .object({ leaseId: Uuid })
  .strict()
  .meta({ id: 'WorkerPoolJobRenew' });
export const WorkerPoolJobRenewed = z
  .object({ leaseExpiresAt: Timestamp })
  .strict()
  .meta({ id: 'WorkerPoolJobRenewed' });
/** The result is untrusted data: the platform re-validates it before anything is persisted. */
export const WorkerPoolJobResult = z
  .object({ leaseId: Uuid, result: JsonObject })
  .strict()
  .meta({ id: 'WorkerPoolJobResult' });
export const WorkerPoolJobFailure = z
  .object({
    leaseId: Uuid,
    errorType: z.enum(POOL_JOB_ERROR_TYPES),
    message: z.string().min(1).max(1000),
    /** A transient failure (e.g. a provider outage) may be retried by the platform. */
    retryable: z.boolean(),
  })
  .strict()
  .meta({ id: 'WorkerPoolJobFailure' });
