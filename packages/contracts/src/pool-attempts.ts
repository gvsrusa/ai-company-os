import { z } from 'zod';
import { POOL_JOB_KINDS } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { RunEventPlace } from './runtime.js';

/** ADR-0162: the provider writes a private worker's publication can send (ADR-0155). */
export const POOL_PROVIDER_MUTATIONS = [
  'treeWithChanges',
  'commitToNewBranch',
  'openPullRequest',
  'mergePullRequest',
] as const;
/** ADR-0162: why a private worker stopped an attempt: its confirmed deadline passed, or a refusal. */
export const POOL_STOP_REASONS = ['lease_expired', 'renewal_refused'] as const;
/** Most provider writes one stop report lists. */
export const POOL_STOP_MUTATIONS_MAX = 20;

export const PoolSentMutation = z
  .object({ method: z.enum(POOL_PROVIDER_MUTATIONS), acknowledged: z.boolean() })
  .strict()
  .meta({ id: 'PoolSentMutation' });

/**
 * ADR-0162: a private worker's report that it stopped one attempt of a job (pool token only).
 * `leaseId` names the attempt. `confirmedLeaseExpiresAt` is the last lease expiry the worker
 * validated (null when it had none); `mutations` the provider writes it had sent, each with
 * whether the provider acknowledged it. Accepted at most once per attempt, also after the lease
 * ended; it never extends a lease or carries a result.
 */
export const WorkerPoolJobStopped = z
  .object({
    leaseId: Uuid,
    reason: z.enum(POOL_STOP_REASONS),
    confirmedLeaseExpiresAt: Timestamp.nullable(),
    mutations: z.array(PoolSentMutation).max(POOL_STOP_MUTATIONS_MAX),
    version: z.string().min(1).max(100).optional(),
  })
  .strict()
  .meta({ id: 'WorkerPoolJobStopped' });

/** `recorded`: this report now stands for the attempt; `duplicate`: one already did. */
export const WorkerPoolJobStopRecorded = z
  .object({ outcome: z.enum(['recorded', 'duplicate']) })
  .strict()
  .meta({ id: 'WorkerPoolJobStopRecorded' });

/** What a private worker said when it stopped one attempt: the worker's own account. */
export const RunLeaseWorkerStop = z
  .object({
    reason: z.enum(POOL_STOP_REASONS),
    /** The last lease expiry the worker validated (worker-reported). */
    confirmedUntil: Timestamp.nullable(),
    mutations: z.array(PoolSentMutation),
    workerVersion: z.string().nullable(),
    receivedAt: Timestamp,
    /** The platform still held this lease when the report arrived. */
    leaseHeldAtReceipt: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunLeaseWorkerStop' });

/**
 * One lease of a pool job. `grantedUntil` and `renewalsGranted` are the platform's record of
 * what it granted (not that the worker received it). `lease`: `held` (still running),
 * `completed` / `failed` (answered under it), `cancelled`, or `ran_out` (the platform's lease
 * ran out without an answer). `stop`: `reported` (the worker's report is in `workerStop`),
 * `unconfirmed` (the lease ran out and no worker report arrived), or `not_applicable`.
 */
export const RunLeaseAttempt = z
  .object({
    attempt: z.number().int().min(1).max(3),
    leasedAt: Timestamp,
    grantedUntil: Timestamp,
    renewalsGranted: z.number().int().min(0),
    lastRenewedAt: Timestamp.nullable(),
    lease: z.enum(['held', 'completed', 'failed', 'cancelled', 'ran_out']),
    endedAt: Timestamp.nullable(),
    stop: z.enum(['reported', 'unconfirmed', 'not_applicable']),
    workerStop: RunLeaseWorkerStop.nullable(),
  })
  .strict()
  .meta({ id: 'RunLeaseAttempt' });

/**
 * The publication result the platform verified and recorded for a publish job (its PR_OPENED or
 * PUBLICATION_CONFLICT event): provider evidence, unlike a worker's report.
 */
export const RunLeasePublication = z
  .object({
    outcome: z.enum(['pull_request', 'conflict']),
    place: RunEventPlace,
    number: z.number().int().positive().nullable(),
    url: z.string().nullable(),
    branch: z.string().nullable(),
    headSha: z.string().nullable(),
    /** The pull request's head tree was checked against the tested revision. */
    verified: z.boolean(),
    /** The attempt found what an earlier attempt had created instead of creating it again. */
    recovered: z.boolean(),
    conflictKind: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'RunLeasePublication' });

/**
 * A pool job of the run whose leases need explaining: more than one attempt, a lease that ran
 * out, or a worker stop report. `historyComplete` is false when some of its attempts happened
 * before attempts were recorded. `externalEffect` (publish jobs only): `verified` (a later
 * verified pull request settles what exists), `conflict` (the platform verified something else
 * exists on the provider), `unverified` (an attempt ended without an answer and no verified
 * result was recorded: inspect the provider).
 */
export const RunLeaseJob = z
  .object({
    jobId: Uuid,
    seq: z.number().int().min(0),
    kind: z.enum(POOL_JOB_KINDS),
    status: z.enum(['queued', 'leased', 'completed', 'failed', 'expired', 'cancelled']),
    attempts: z.number().int().min(0).max(3),
    historyComplete: z.boolean(),
    timeline: z.array(RunLeaseAttempt),
    publication: RunLeasePublication.nullable(),
    externalEffect: z.enum(['verified', 'conflict', 'unverified']).nullable(),
  })
  .strict()
  .meta({ id: 'RunLeaseJob' });

/** Most jobs the lease timeline lists. */
export const RUN_LEASE_JOBS_MAX = 50;

/** ADR-0162: the run's private-worker lease timeline (only jobs whose leases need explaining). */
export const RunLeaseAttempts = z
  .object({
    jobs: z.array(RunLeaseJob),
    /** Every pool job of the run, explained or not. */
    jobCount: z.number().int().min(0),
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunLeaseAttempts' });
