import { z } from 'zod';
import { POOL_JOB_KINDS } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';

/** ADR-0196: the phases of a private pool job, in the order the platform saw them. */
export const POOL_JOB_PHASES = [
  'queued',
  'leased',
  'renewed',
  'renewal_refused',
  'lease_ran_out',
  'completed',
  'failed',
  'expired',
  'cancelled',
  'worker_stopped',
  'pickup_timeout',
  'observed',
] as const;

/**
 * Who recorded a phase: `pool_api` (the platform, serving a pool worker's request), the
 * `hosted_activity` that waits for the job, or another `platform` path (e.g. a cancelled run).
 */
export const POOL_PHASE_OBSERVERS = ['pool_api', 'hosted_activity', 'platform'] as const;

/**
 * One phase of a pool job. `at` is the platform's clock. `source: worker` marks a worker's own
 * claim (only `worker_stopped`); its `workerReportedAt` is the worker's clock, never the
 * platform's. `durationMs` (platform clock): pickup wait for `leased`/`pickup_timeout`, lease held
 * for `completed`/`failed`/`cancelled` (of a lease)/`lease_ran_out`, completion-observation lag for
 * `observed`. `detail`: why a job expired (`lease_limit`, `deadline`, `lease_lost`), why a pickup
 * timed out (`passed_over`: only workers of an incompatible release polled; `no_worker`), why a
 * renewal was refused, the worker's stop reason, or the status an `observed` job had.
 * `correlationId` is the run's own (the request that queued it); it grants nothing.
 */
export const RunPoolPhase = z
  .object({
    phase: z.enum(POOL_JOB_PHASES),
    attempt: z.number().int().min(1).max(3).nullable(),
    at: Timestamp,
    observer: z.enum(POOL_PHASE_OBSERVERS),
    source: z.enum(['platform', 'worker']),
    durationMs: z.number().int().min(0).nullable(),
    workerReportedAt: Timestamp.nullable(),
    detail: z.string().nullable(),
    /** Poll transactions the hosted activity made before it observed the job (`observed`). */
    polls: z.number().int().min(0).nullable(),
    correlationId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'RunPoolPhase' });

/** Where a job's time went (sums of phase durations; null when no such phase was recorded). */
export const RunPoolWaits = z
  .object({
    pickupMs: z.number().int().min(0).nullable(),
    leaseHeldMs: z.number().int().min(0).nullable(),
    observationLagMs: z.number().int().min(0).nullable(),
  })
  .strict()
  .meta({ id: 'RunPoolWaits' });

/** A pool job of the run; `historyComplete` is false for a job queued before phases were kept. */
export const RunPoolTimelineJob = z
  .object({
    jobId: Uuid,
    seq: z.number().int().min(0),
    kind: z.enum(POOL_JOB_KINDS),
    status: z.enum(['queued', 'leased', 'completed', 'failed', 'expired', 'cancelled']),
    attempts: z.number().int().min(0).max(3),
    historyComplete: z.boolean(),
    waits: RunPoolWaits,
    phases: z.array(RunPoolPhase),
  })
  .strict()
  .meta({ id: 'RunPoolTimelineJob' });

/** Most jobs, and most phases in all, the pool timeline lists. */
export const RUN_POOL_TIMELINE_JOBS_MAX = 50;
export const RUN_POOL_TIMELINE_PHASES_MAX = 2000;

/** ADR-0196: the run's private pool jobs and their phases, from durable records. */
export const RunPoolTimeline = z
  .object({
    runId: Uuid,
    correlationId: Uuid.nullable(),
    jobs: z.array(RunPoolTimelineJob),
    /** Every pool job of the run, listed or not. */
    jobCount: z.number().int().min(0),
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunPoolTimeline' });
