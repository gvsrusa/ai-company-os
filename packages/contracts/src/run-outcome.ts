import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * What the outcome reconciler last saw of a dispatched run's workflow (ADR-0093). `watching`:
 * the workflow is running; `unknown`: the execution service was unreachable or has no history of
 * the workflow, so the outcome is not known and the run stays open; `recovered`: the workflow
 * ended without recording an outcome and the run was failed with the observed reason; `closed`:
 * the run recorded its own outcome. `workflowStatus` is Temporal's status name, `NOT_FOUND` or
 * `UNREACHABLE`; `detail` is diagnostic text from the execution service (plain text, untrusted).
 */
/**
 * An owner's closure of a fenced run whose outcome is unknown (ADR-0097): the local decision,
 * recorded apart from the remote observation it was bound to. It never says that a request to a
 * provider or a pool was undone, or that it cost nothing: `unsettledCalls` stay held in full.
 */
export const RunAbandonment = z
  .object({
    runId: Uuid,
    decidedBy: Uuid,
    decidedAt: Timestamp,
    /** The owner's reason (plain text). */
    reason: z.string(),
    /** The outcome-check revision the owner confirmed. */
    checkRevision: z.number().int().positive(),
    /** What the execution service was last seen to say: still unknown. */
    workflowStatus: z.enum(['NOT_FOUND', 'UNREACHABLE']),
    lastCheckedAt: Timestamp.nullable(),
    cancelRequestedAt: Timestamp,
    unsettledCalls: z.number().int().nonnegative(),
    unsettledMicros: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'RunAbandonment' });

export const RunOutcomeCheck = z
  .object({
    runId: Uuid,
    /** `abandoned`: an owner closed the run while the outcome was unknown (ADR-0097). */
    state: z.enum(['watching', 'unknown', 'recovered', 'closed', 'abandoned']),
    workflowStatus: z.string().nullable(),
    detail: z.string().nullable(),
    checks: z.number().int().nonnegative(),
    firstCheckedAt: Timestamp.nullable(),
    lastCheckedAt: Timestamp.nullable(),
    /** When it is looked at again; null once the run has ended. */
    nextCheckAt: Timestamp.nullable(),
    recoveredAt: Timestamp.nullable(),
    /** Moves with every change of what was observed; an abandonment confirms one (ADR-0097). */
    revision: z.number().int().positive(),
    abandonment: RunAbandonment.nullable(),
  })
  .strict()
  .meta({ id: 'RunOutcomeCheck' });

/** Why an owner cannot close a run with an unknown outcome now (ADR-0097). */
export const RUN_ABANDON_BLOCKERS = [
  /** The run already ended. */
  'run_ended',
  /** No cancellation was committed: cancel the run first, so nothing new can start. */
  'not_fenced',
  /** The platform has not looked at the run's workflow yet, or it is known (running, ended). */
  'outcome_not_unknown',
  /** Only an owner closes a run with an unknown outcome. */
  'not_owner',
] as const;

/**
 * What an owner reviews before closing a fenced run with an unknown outcome (ADR-0097): the last
 * observation (and its revision, which the closure confirms), the cancellation, the effects the
 * run recorded and the model calls never settled.
 */
export const RunAbandonmentReview = z
  .object({
    runId: Uuid,
    runState: z.string(),
    eligible: z.boolean(),
    blockers: z.array(z.enum(RUN_ABANDON_BLOCKERS)),
    observation: z
      .object({
        state: z.enum(['watching', 'unknown', 'recovered', 'closed', 'abandoned']),
        workflowStatus: z.string().nullable(),
        /** Diagnostic text from the execution service (plain text, untrusted). */
        detail: z.string().nullable(),
        checks: z.number().int().nonnegative(),
        lastCheckedAt: Timestamp.nullable(),
        revision: z.number().int().positive(),
      })
      .strict()
      .nullable(),
    cancellation: z
      .object({
        requestedAt: Timestamp,
        requestedBy: Uuid.nullable(),
        /** Delivery to the workflow (ADR-0092); null for a request recorded without one. */
        delivery: z.enum(['pending', 'delivered', 'run_ended', 'workflow_closed']).nullable(),
      })
      .strict()
      .nullable(),
    effects: z
      .object({
        /** Model calls authorized against the ledger (ADR-0069). */
        modelCalls: z.number().int().nonnegative(),
        /** Tool effects authorized at the fence (ADR-0092). */
        toolEffects: z.number().int().nonnegative(),
        publications: z.number().int().nonnegative(),
        events: z.number().int().nonnegative(),
        lastEventAt: Timestamp.nullable(),
      })
      .strict(),
    unsettled: z
      .object({
        /** Calls authorized and never settled: they may have been sent and stay held in full. */
        calls: z.number().int().nonnegative(),
        micros: z.number().int().nonnegative(),
      })
      .strict(),
    abandonment: RunAbandonment.nullable(),
  })
  .strict()
  .meta({ id: 'RunAbandonmentReview' });

/**
 * Closes a fenced run with an unknown outcome (ADR-0097). `runId` and `checkRevision` bind the
 * confirmation to the run and the observation the owner reviewed; either moving refuses it.
 */
export const RunAbandonRequest = z
  .object({
    runId: Uuid,
    checkRevision: z.number().int().positive(),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict()
  .meta({ id: 'RunAbandonRequest' });
