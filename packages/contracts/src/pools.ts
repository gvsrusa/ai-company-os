import { z } from 'zod';
import {
  POOL_JOB_ERROR_TYPES,
  POOL_JOB_KINDS,
  POOL_JOB_OPERATIONS,
  POOL_LEASE_MAX_WAIT_SECONDS,
  POOL_TOKEN_PATTERN,
} from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import {
  RuntimeComponent,
  RuntimeRetirementNotice,
  WorkerRuntimeInventory,
} from './runtime-inventory.js';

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
    /**
     * ADR-0195: whether the shared pool token still heartbeats, leases and answers jobs (true for
     * every pool until its owner turns it off once each installation enrolled). Off, the token
     * only enrolls installations.
     */
    sharedTokenJobs: z.boolean(),
    /** ADR-0195: whether new installations may enroll with the pool token. */
    enrollmentOpen: z.boolean(),
    /** ADR-0195: If-Match token of `sharedTokenJobs` and `enrollmentOpen`. */
    accessVersion: z.number().int().positive(),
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
    /** ADR-0204: what this host runs sandboxed jobs on, as its container engine reports it. */
    runtime: z
      .object({ components: z.array(RuntimeComponent).max(16) })
      .strict()
      .optional(),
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
    /**
     * ADR-0204: the runtime components the operator retired, sent only in answer to a heartbeat
     * that reported `runtime`. The worker refuses to start a sandboxed job on any of them.
     */
    retiredRuntimes: z.array(RuntimeRetirementNotice).optional(),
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

/** ADR-0195: the owner's switches for the shared pool token (If-Match: `accessVersion`). */
export const WorkerPoolAccessUpdate = z
  .object({ sharedTokenJobs: z.boolean(), enrollmentOpen: z.boolean() })
  .strict()
  .meta({ id: 'WorkerPoolAccessUpdate' });

/** ADR-0195: a lease an installation still holds; it runs out at `leaseExpiresAt`. */
export const WorkerInstallationHeldLease = z
  .object({
    jobId: Uuid,
    attempt: z.number().int().min(1).max(3),
    leaseExpiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'WorkerInstallationHeldLease' });

/** ADR-0195: one enrolled installation (machine) of a private worker pool. */
export const WorkerInstallation = z
  .object({
    id: Uuid,
    poolId: Uuid,
    status: z.enum(['active', 'revoked']),
    /** If-Match token of the revocation. */
    version: z.number().int().positive(),
    /** First 16 hex digits of the SHA-256 of its Ed25519 public key (`SHA256:…`). */
    keyFingerprint: z.string(),
    enrolledVersion: z.string(),
    lastVersion: z.string().nullable(),
    /** Seen within the last 120 seconds (never for a revoked installation). */
    online: z.boolean(),
    lastSeenAt: Timestamp.nullable(),
    /** When its latest unexpired credential expires; null when it holds none. */
    credentialExpiresAt: Timestamp.nullable(),
    createdAt: Timestamp,
    revokedAt: Timestamp.nullable(),
    /** Leases it still holds; after a revocation they are not renewed and run out as shown. */
    heldLeases: z.array(WorkerInstallationHeldLease),
    /** ADR-0204: what it last reported it runs sandboxed jobs on; null: unknown inventory. */
    runtimeInventory: WorkerRuntimeInventory.nullable(),
  })
  .strict()
  .meta({ id: 'WorkerInstallation' });

/**
 * ADR-0195: who held one recent lease: an installation, the shared pool token, or `unavailable`
 * for leases from before installation identity (never inferred afterwards).
 */
export const WorkerPoolLeaseHolder = z
  .object({
    jobId: Uuid,
    attempt: z.number().int().min(1).max(3),
    leasedAt: Timestamp,
    endedAs: z.enum(['completed', 'failed', 'cancelled', 'lease_ran_out']).nullable(),
    holder: z.enum(['installation', 'shared_token', 'unavailable']),
    installationId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'WorkerPoolLeaseHolder' });

export const WorkerInstallationList = z
  .object({
    poolId: Uuid,
    poolStatus: z.enum(['active', 'revoked']),
    sharedTokenJobs: z.boolean(),
    enrollmentOpen: z.boolean(),
    accessVersion: z.number().int().positive(),
    items: z.array(WorkerInstallation),
    /**
     * ADR-0204: what the hosts using the shared pool token last reported; null: unknown
     * inventory (no such host ever reported).
     */
    sharedTokenRuntimeInventory: WorkerRuntimeInventory.nullable(),
    /** The 20 most recent leases of the pool's jobs, newest first. */
    recentLeases: z.array(WorkerPoolLeaseHolder),
    /** Whether the reader may revoke installations and change the pool's access. */
    changePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'WorkerInstallationList' });

const Key32 = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const Signature64 = z.string().regex(/^[A-Za-z0-9_-]{86}$/);

/** ADR-0195: enrollment (Authorization: Bearer <pool token>) with the installation's own key. */
export const WorkerInstallationEnroll = z
  .object({
    /** The raw 32-byte Ed25519 public key, base64url without padding. */
    publicKey: Key32,
    version: PoolVersion,
  })
  .strict()
  .meta({ id: 'WorkerInstallationEnroll' });
export const WorkerInstallationEnrolled = z
  .object({ installationId: Uuid, poolId: Uuid, tenantId: Uuid })
  .strict()
  .meta({ id: 'WorkerInstallationEnrolled' });
/** A single-use server nonce; sign it within `expiresInSeconds`. */
export const WorkerInstallationChallenge = z
  .object({ challenge: Key32, expiresInSeconds: z.number().int().positive() })
  .strict()
  .meta({ id: 'WorkerInstallationChallenge' });
/**
 * Proof of possession: the Ed25519 signature (base64url, 64 bytes) over the UTF-8 bytes of
 * `aicos-installation-credential/v1\n<installationId>\n<challenge>`.
 */
export const WorkerInstallationCredentialRequest = z
  .object({ challenge: Key32, signature: Signature64 })
  .strict()
  .meta({ id: 'WorkerInstallationCredentialRequest' });
/** A bearer credential (`aicos_inst_…`) for the pool endpoints, valid until `expiresAt`. */
export const WorkerInstallationCredential = z
  .object({
    token: z.string().regex(/^aicos_inst_[A-Za-z0-9_-]{43}$/),
    expiresAt: Timestamp,
    expiresInSeconds: z.number().int().positive(),
  })
  .strict()
  .meta({ id: 'WorkerInstallationCredential' });
