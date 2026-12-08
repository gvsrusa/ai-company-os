import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import {
  RoutineDisposition,
  RoutineFold,
  RoutineLocalTime,
  RoutineMissedTrigger,
  RoutineOccurrenceState,
  RoutineTimeZone,
} from './oneshot-routines.js';

/**
 * Cowork 19b (docs/design/cowork/BATCH5.md §19b, ADR-0231 addendum): approve recurrence and
 * reconcile missed triggers within the sponsor's cap.
 *
 * A recurring schedule is a five-field cron in an IANA zone (wall times the clocks skip name no
 * instant; a wall time shown twice uses the reviewed `fold` once) or a fixed elapsed interval
 * from an approved anchor. Each revision is immutable: instruction, schedule, end of authority,
 * missed-trigger rule (default skip; at most one approved catch-up per recovery window), fresh or
 * continuing conversation context (latest or pinned revision boundary), and per-occurrence and
 * cumulative caps (default $0; positive caps need an owner). Authority (draft, enabled, paused,
 * ended, cancelled) is separate from each occurrence's disposition.
 */

/** Occurrences at least 15 minutes apart; intervals up to 92 days; authority up to 366 days. */
export const RECURRENCE_MIN_SPACING_SECONDS = 900;
export const RECURRENCE_MAX_INTERVAL_SECONDS = 92 * 86_400;
export const RECURRENCE_MAX_AUTHORITY_DAYS = 366;
export const RECURRENCE_MAX_OCCURRENCE_MICROS = 1_000_000;
export const RECURRENCE_MAX_CUMULATIVE_MICROS = 100_000_000;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const CronField = /^[0-9*/,-]+$/;
/** Five fields separated by single spaces (the API checks each field's range). */
export const RoutineCronExpression = z
  .string()
  .min(9)
  .max(120)
  .refine((s) => {
    const parts = s.split(' ');
    return parts.length === 5 && parts.every((p) => CronField.test(p));
  }, 'Expected five fields: minute hour day-of-month month day-of-week');

export const RecurrenceSchedule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cron'), expression: RoutineCronExpression }).strict(),
  z
    .object({
      kind: z.literal('interval'),
      everySeconds: z
        .number()
        .int()
        .min(RECURRENCE_MIN_SPACING_SECONDS)
        .max(RECURRENCE_MAX_INTERVAL_SECONDS),
      anchorLocalTime: RoutineLocalTime,
    })
    .strict(),
]);
export type RecurrenceSchedule = z.infer<typeof RecurrenceSchedule>;

export const RecurrenceContext = z.union([
  z.object({ kind: z.literal('fresh') }).strict(),
  z
    .object({ kind: z.literal('continuing'), sessionId: Uuid, boundary: z.literal('latest') })
    .strict(),
  z
    .object({
      kind: z.literal('continuing'),
      sessionId: Uuid,
      boundary: z.literal('pinned'),
      pinnedRevision: z.number().int().min(0),
    })
    .strict(),
]);
export type RecurrenceContext = z.infer<typeof RecurrenceContext>;

const Caps = {
  occurrenceCapMicros: z.number().int().min(0).max(RECURRENCE_MAX_OCCURRENCE_MICROS).optional(),
  cumulativeCapMicros: z.number().int().min(0).max(RECURRENCE_MAX_CUMULATIVE_MICROS).optional(),
};
const capsOrdered = (t: {
  occurrenceCapMicros?: number | undefined;
  cumulativeCapMicros?: number | undefined;
}) => (t.cumulativeCapMicros ?? 0) >= (t.occurrenceCapMicros ?? 0);
const capsMessage = { message: 'The cumulative cap must be at least the per-occurrence cap' };

const ProposalShape = {
  title: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(8000),
  schedule: RecurrenceSchedule,
  timeZone: RoutineTimeZone,
  /** The reviewed choice for a repeated wall time (and a repeated anchor); default earlier. */
  fold: RoutineFold.nullable().optional(),
  endsAt: Timestamp,
  missedTrigger: RoutineMissedTrigger.optional(),
  ...Caps,
};
const TermsShape = {
  projectId: Uuid,
  agentId: Uuid,
  ...ProposalShape,
  context: RecurrenceContext.optional(),
};

/** `POST /v1/companies/{companyId}/recurring-routines/preview`. */
export const RecurringRoutineTerms = z.object(TermsShape).strict().refine(capsOrdered, capsMessage);
export type RecurringRoutineTerms = z.infer<typeof RecurringRoutineTerms>;

/** `POST …/recurring-routines` and `POST /v1/recurring-routines/{id}/revisions`. */
export const RecurringRoutineApproval = z
  .object({ ...TermsShape, previewBasis: Digest })
  .strict()
  .refine(capsOrdered, capsMessage);
export type RecurringRoutineApproval = z.infer<typeof RecurringRoutineApproval>;

/** `POST /v1/agent-runs/{runId}/routine-proposals`: the run's own project/employee, fresh. */
export const RecurringRoutineProposal = z
  .object({
    ...ProposalShape,
    context: z
      .object({ kind: z.literal('fresh') })
      .strict()
      .optional(),
  })
  .strict()
  .refine(capsOrdered, capsMessage);
export type RecurringRoutineProposal = z.infer<typeof RecurringRoutineProposal>;

/** `POST /v1/recurring-routines/{id}/approval`: activate a draft exactly as previewed. */
export const RecurringDraftApproval = z.object({ previewBasis: Digest }).strict();
export type RecurringDraftApproval = z.infer<typeof RecurringDraftApproval>;

/** `POST /v1/recurring-routines/{id}/resume`. */
export const RecurringRoutineResume = z
  .object({ previewBasis: Digest, catchUp: z.boolean().optional() })
  .strict();
export type RecurringRoutineResume = z.infer<typeof RecurringRoutineResume>;

/** One instant the schedule names, as the zone's clock reads it. */
export const RecurrenceInstant = z
  .object({
    at: Timestamp,
    localTime: RoutineLocalTime,
    utcOffsetSeconds: z.number().int(),
    /** Set when the zone shows this wall time twice: the fold used. */
    fold: RoutineFold.nullable(),
  })
  .strict();
export type RecurrenceInstant = z.infer<typeof RecurrenceInstant>;

const NormalizedTerms = z
  .object({
    projectId: Uuid,
    agentId: Uuid,
    title: z.string(),
    instruction: z.string(),
    schedule: RecurrenceSchedule,
    timeZone: z.string(),
    fold: RoutineFold,
    endsAt: Timestamp,
    missedTrigger: RoutineMissedTrigger,
    context: RecurrenceContext,
    occurrenceCapMicros: z.number().int(),
    cumulativeCapMicros: z.number().int(),
  })
  .strict();

export const RecurringRoutinePreview = z
  .object({
    basis: Digest,
    canApprove: z.boolean(),
    terms: NormalizedTerms,
    schedule: z
      .object({
        kind: z.enum(['cron', 'interval']),
        timeZone: z.string(),
        fold: RoutineFold,
        anchor: z
          .object({
            localTime: RoutineLocalTime,
            at: Timestamp,
            utcOffsetSeconds: z.number().int(),
            fold: RoutineFold.nullable(),
          })
          .strict()
          .nullable(),
        upcoming: z.array(RecurrenceInstant).max(5),
        occurrencesBeforeEnd: z.number().int().min(1),
        countCapped: z.boolean(),
        dst: z
          .object({
            skippedLocalTimes: z.array(RoutineLocalTime),
            repeatedLocalTimes: z.array(RecurrenceInstant),
          })
          .strict(),
        endsAt: Timestamp,
      })
      .strict(),
    sponsor: z
      .object({ userId: Uuid, role: z.enum(['owner', 'admin', 'member', 'service']) })
      .strict(),
    project: z
      .object({
        id: Uuid,
        name: z.string(),
        objective: z.object({ id: Uuid, title: z.string().nullable() }).strict().nullable(),
      })
      .strict(),
    employee: z
      .object({ id: Uuid, name: z.string(), version: z.number().int(), status: z.string() })
      .strict(),
    route: z
      .object({
        routing: z.string(),
        modelRoutes: z.array(z.string()),
        location: z.enum(['hosted', 'private']),
        workerPool: z.object({ id: Uuid, name: z.string().nullable() }).strict().nullable(),
      })
      .strict(),
    reasoning: z
      .object({
        applied: z.literal('provider_default'),
        supportedLevels: z.array(z.enum(['low', 'medium', 'high'])).nullable(),
      })
      .strict(),
    context: z.union([
      z.object({ kind: z.literal('fresh') }).strict(),
      z
        .object({
          kind: z.literal('continuing'),
          sessionId: Uuid,
          boundary: z.enum(['latest', 'pinned']),
          pinnedRevision: z.number().int().nullable(),
          currentRevision: z.number().int(),
        })
        .strict(),
    ]),
    spend: z
      .object({
        occurrenceCapMicros: z.number().int(),
        cumulativeCapMicros: z.number().int(),
        ownerApprovalRequired: z.boolean(),
        companyAuthorization: z
          .object({
            version: z.number().int(),
            perOccurrenceMicros: z.number().int(),
            rolling24hMicros: z.number().int(),
            expiresAt: Timestamp,
          })
          .strict()
          .nullable(),
        /** The company's unattended authorization ends before this schedule does. */
        companyAuthorizationEndsFirst: z.boolean(),
        policyMaxCostMicros: z.number().int(),
        maximumPerOccurrenceMicros: z.number().int().min(0),
        basis: z.enum([
          'none_requested',
          'company_authorization_missing',
          'company_authorization_expires_before_due',
          'authorized',
        ]),
      })
      .strict(),
    policyVersion: z.number().int(),
    endsAt: Timestamp,
    missedTrigger: RoutineMissedTrigger,
    blockers: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
  })
  .strict();
export type RecurringRoutinePreview = z.infer<typeof RecurringRoutinePreview>;

export const RecurringAuthority = z.enum(['draft', 'enabled', 'paused', 'ended', 'cancelled']);
export type RecurringAuthority = z.infer<typeof RecurringAuthority>;

const StoredSchedule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cron'), expression: z.string() }).strict(),
  z
    .object({
      kind: z.literal('interval'),
      everySeconds: z.number().int(),
      anchorLocalTime: RoutineLocalTime,
      anchorAt: Timestamp,
      anchorUtcOffsetSeconds: z.number().int(),
    })
    .strict(),
]);

const RevisionTerms = z
  .object({
    instruction: z.string(),
    schedule: StoredSchedule,
    timeZone: z.string(),
    fold: RoutineFold,
    endsAt: Timestamp,
    missedTrigger: RoutineMissedTrigger,
    context: z.union([
      z.object({ kind: z.literal('fresh') }).strict(),
      z
        .object({
          kind: z.literal('continuing'),
          sessionId: Uuid,
          boundary: z.enum(['latest', 'pinned']),
          pinnedRevision: z.number().int().nullable(),
        })
        .strict(),
    ]),
    occurrenceCapMicros: z.number().int(),
    cumulativeCapMicros: z.number().int(),
  })
  .strict();

const SummaryShape = {
  id: Uuid,
  companyId: Uuid,
  kind: z.literal('recurring'),
  title: z.string(),
  project: z.object({ id: Uuid, name: z.string() }).strict(),
  employee: z.object({ id: Uuid, name: z.string() }).strict(),
  authority: RecurringAuthority,
  revision: z.number().int().positive(),
  terms: RevisionTerms,
  /** Who approved the revision in force; null for an agent's draft not yet approved. */
  sponsor: z
    .object({
      userId: Uuid,
      role: z.enum(['owner', 'admin', 'member']),
      approvedAt: Timestamp,
    })
    .strict()
    .nullable(),
  origin: z.object({ kind: z.enum(['person', 'agent']), runId: Uuid.nullable() }).strict(),
  /** The waiting occurrence (at most one). */
  next: z.object({ id: Uuid, dueAt: Timestamp, revision: z.number().int() }).strict().nullable(),
  lastOccurrence: z
    .object({
      id: Uuid,
      dueAt: Timestamp,
      state: RoutineOccurrenceState,
      disposition: RoutineDisposition,
    })
    .strict()
    .nullable(),
  version: z.number().int().positive(),
  createdAt: Timestamp,
};

export const RecurringRoutineSummary = z.object(SummaryShape).strict();
export type RecurringRoutineSummary = z.infer<typeof RecurringRoutineSummary>;
export const RecurringRoutineList = z.object({ items: z.array(RecurringRoutineSummary) }).strict();
export type RecurringRoutineList = z.infer<typeof RecurringRoutineList>;

export const RecurringOccurrence = z
  .object({
    id: Uuid,
    revision: z.number().int(),
    dueAt: Timestamp,
    localTime: RoutineLocalTime,
    state: RoutineOccurrenceState,
    disposition: RoutineDisposition,
    /** Fired after the grace period as its recovery window's one catch-up. */
    late: z.boolean(),
    attempts: z.number().int().min(0),
    reasonCode: z.string().nullable(),
    reason: z.string().nullable(),
    decidedBy: Uuid.nullable(),
    decidedAt: Timestamp.nullable(),
    taskId: Uuid.nullable(),
    runId: Uuid.nullable(),
    /** The conversation revision a continuing occurrence was authorized to use. */
    context: z.object({ sessionId: Uuid, revision: z.number().int() }).strict().nullable(),
    run: z.object({ state: z.string(), outcome: z.string().nullable() }).strict().nullable(),
    admission: z
      .object({
        requestId: Uuid,
        state: z.string().nullable(),
        reason: z.string().nullable(),
        reservedMicros: z.number().int(),
        settledMicros: z.number().int(),
        outstandingMicros: z.number().int(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type RecurringOccurrence = z.infer<typeof RecurringOccurrence>;

export const RecurringHistoryEntry = z
  .object({
    id: Uuid,
    revision: z.number().int(),
    kind: z.enum([
      'proposed',
      'approved',
      'revised',
      'paused',
      'resumed',
      'ended',
      'cancelled',
      'skipped_interval',
    ]),
    at: Timestamp,
    actorType: z.enum(['human', 'service']),
    actorId: Uuid,
    runId: Uuid.nullable(),
    reasonCode: z.string().nullable(),
    reason: z.string().nullable(),
    skippedCount: z.number().int().nullable(),
    skippedFrom: Timestamp.nullable(),
    skippedThrough: Timestamp.nullable(),
    catchUpDueAt: Timestamp.nullable(),
  })
  .strict();
export type RecurringHistoryEntry = z.infer<typeof RecurringHistoryEntry>;

/** `GET /v1/recurring-routines/{id}` and every write's response. */
export const RecurringRoutine = z
  .object({
    ...SummaryShape,
    previewBasis: Digest.nullable(),
    /** The exact preview the sponsor approved for the revision in force. */
    approvedPreview: RecurringRoutinePreview.omit({ canApprove: true }).nullable(),
    cursorAt: Timestamp.nullable(),
    /** The authority's end has passed. */
    expired: z.boolean(),
    upcoming: z.array(RecurrenceInstant).max(5),
    spentMicros: z.number().int().min(0),
    closedAt: Timestamp.nullable(),
    cancelledBy: Uuid.nullable(),
    cancelledAt: Timestamp.nullable(),
    occurrences: z.array(RecurringOccurrence),
    revisions: z.array(
      z
        .object({
          revision: z.number().int(),
          createdAt: Timestamp,
          createdBy: Uuid.nullable(),
          proposedByRunId: Uuid.nullable(),
          proposedByAgentId: Uuid.nullable(),
          sponsor: z
            .object({ userId: Uuid, role: z.enum(['owner', 'admin', 'member']) })
            .strict()
            .nullable(),
          approvedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
    history: z.array(RecurringHistoryEntry),
    viewer: z
      .object({
        canApprove: z.boolean(),
        canPause: z.boolean(),
        canResume: z.boolean(),
        canRevise: z.boolean(),
        canCancel: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type RecurringRoutine = z.infer<typeof RecurringRoutine>;

/** `GET /v1/recurring-routines/{id}/resume-preview`: what resuming now would do. */
export const RecurringResumePreview = z
  .object({
    routineId: Uuid,
    version: z.number().int(),
    revision: z.number().int(),
    expired: z.boolean(),
    skipped: z
      .object({
        count: z.number().int().min(0),
        countCapped: z.boolean(),
        first: Timestamp.nullable(),
        last: Timestamp.nullable(),
      })
      .strict(),
    catchUp: z
      .object({ approved: z.boolean(), available: z.boolean(), dueAt: Timestamp.nullable() })
      .strict(),
    next: Timestamp.nullable(),
    endsAt: Timestamp,
    basis: Digest,
  })
  .strict();
export type RecurringResumePreview = z.infer<typeof RecurringResumePreview>;
