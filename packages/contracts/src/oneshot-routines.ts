import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * Cowork 19a (docs/design/cowork/BATCH4.md §19a, ADR-0231): authorize one scheduled occurrence
 * and inspect its disposition.
 *
 * A person previews exactly what would run — instruction, sponsor, project/objective, employee,
 * route/location, supported reasoning, a fresh context, the local time in an IANA zone with its
 * resolved UTC instant, expiry and spend — and approves that preview by its basis digest. A
 * local time the zone's clock shows twice (DST fold) needs an explicit `fold`; one it skips (DST
 * gap) is refused. Unpaid authority is the default ($0). With an owner's approval a routine may
 * spend at most $1 per occurrence; the company's rolling $10 per 24 h, policy, mandate,
 * outstanding-reservation and descendant limits still apply at admission. A missed occurrence
 * is skipped unless the approval allows one catch-up of the original occurrence and terms.
 */

/** Pilot ceilings (DECISIONS §2). */
export const ROUTINE_MAX_SPEND_MICROS = 1_000_000;
export const ROUTINE_COMPANY_ROLLING_24H_MICROS = 10_000_000;
/** The furthest ahead a one-shot may be scheduled, and how long an approval outlives it. */
export const ROUTINE_MAX_LEAD_DAYS = 366;
export const ROUTINE_MAX_WINDOW_DAYS = 7;
/** How late an occurrence may fire before it counts as missed. */
export const ROUTINE_GRACE_MINUTES = 10;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

/** A wall-clock minute without offset, `YYYY-MM-DDTHH:MM`. */
export const RoutineLocalTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, 'Expected YYYY-MM-DDTHH:MM')
  .refine((s) => {
    const d = new Date(`${s}:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 16) === s;
  }, 'Not a real date and time');

/** An IANA zone name (`Area/Location…` or `UTC`); the API checks that the zone exists. */
export const RoutineTimeZone = z
  .string()
  .min(1)
  .max(64)
  .regex(
    /^(UTC|[A-Z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)+)$/,
    'Expected an IANA time zone such as Europe/Berlin',
  );

export const RoutineFold = z.enum(['earlier', 'later']);
export const RoutineMissedTrigger = z.enum(['skip', 'catch_up_once']);
export const RoutineContext = z.object({ kind: z.literal('fresh') }).strict();

const TermsShape = {
  projectId: Uuid,
  agentId: Uuid,
  title: z.string().trim().min(1).max(200),
  instruction: z.string().trim().min(1).max(8000),
  localTime: RoutineLocalTime,
  timeZone: RoutineTimeZone,
  /** Required when the local time occurs twice; ignored (recorded as null) otherwise. */
  fold: RoutineFold.nullable().optional(),
  expiresAt: Timestamp,
  spendLimitMicros: z.number().int().min(0).max(ROUTINE_MAX_SPEND_MICROS).optional(),
  missedTrigger: RoutineMissedTrigger.optional(),
  context: RoutineContext.optional(),
};

/** `POST /v1/companies/{companyId}/routines/preview`. */
export const OneShotRoutineTerms = z.object(TermsShape).strict();
export type OneShotRoutineTerms = z.infer<typeof OneShotRoutineTerms>;

/** `POST /v1/companies/{companyId}/routines`: the previewed terms and the basis shown. */
export const OneShotRoutineApproval = z.object({ ...TermsShape, previewBasis: Digest }).strict();
export type OneShotRoutineApproval = z.infer<typeof OneShotRoutineApproval>;

const Candidate = z
  .object({ fold: RoutineFold, dueAt: Timestamp, utcOffsetSeconds: z.number().int() })
  .strict();

export const RoutineSpendBasis = z.enum([
  'none_requested',
  'company_authorization_missing',
  'company_authorization_expires_before_due',
  'authorized',
]);

/** What would run, as the sponsor approves it. `basis` is null while a DST fold is unchosen. */
export const OneShotRoutinePreview = z
  .object({
    basis: Digest.nullable(),
    canApprove: z.boolean(),
    terms: z
      .object({
        projectId: Uuid,
        agentId: Uuid,
        title: z.string(),
        instruction: z.string(),
        localTime: RoutineLocalTime,
        timeZone: z.string(),
        fold: RoutineFold.nullable(),
        expiresAt: Timestamp,
        spendLimitMicros: z.number().int(),
        missedTrigger: RoutineMissedTrigger,
        context: RoutineContext,
      })
      .strict(),
    schedule: z
      .object({
        localTime: RoutineLocalTime,
        timeZone: z.string(),
        ambiguous: z.boolean(),
        candidates: z.array(Candidate).max(2),
        fold: RoutineFold.nullable(),
        dueAt: Timestamp.nullable(),
        utcOffsetSeconds: z.number().int().nullable(),
      })
      .strict(),
    sponsor: z.object({ userId: Uuid, role: z.enum(['owner', 'admin', 'member']) }).strict(),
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
        /** null: the route declares no reasoning control (unknown). */
        supportedLevels: z.array(z.enum(['low', 'medium', 'high'])).nullable(),
      })
      .strict(),
    context: RoutineContext,
    spend: z
      .object({
        requestedMicros: z.number().int(),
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
        policyMaxCostMicros: z.number().int(),
        /** The most the occurrence could spend as approved (the lowest bound known now). */
        maximumMicros: z.number().int().min(0),
        basis: RoutineSpendBasis,
      })
      .strict(),
    policyVersion: z.number().int(),
    expiresAt: Timestamp,
    missedTrigger: RoutineMissedTrigger,
    blockers: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
  })
  .strict();
export type OneShotRoutinePreview = z.infer<typeof OneShotRoutinePreview>;

/** Authority: approved and waiting, fired once, ended without firing, or stopped by a person. */
export const RoutineAuthority = z.enum(['enabled', 'consumed', 'ended', 'cancelled']);
export const RoutineOccurrenceState = z.enum([
  'scheduled',
  'fired',
  'skipped',
  'denied',
  'expired',
  'cancelled',
]);
/** The occurrence's decision, or once fired, where its run stands. */
export const RoutineDisposition = z.enum([
  'scheduled',
  'queued',
  'held',
  'running',
  'settled',
  'reconciliation_required',
  'skipped',
  'denied',
  'expired',
  'cancelled',
]);
export type RoutineDisposition = z.infer<typeof RoutineDisposition>;

const Schedule = z
  .object({
    localTime: RoutineLocalTime,
    timeZone: z.string(),
    utcOffsetSeconds: z.number().int(),
    fold: RoutineFold.nullable(),
    dueAt: Timestamp,
  })
  .strict();

const SummaryShape = {
  id: Uuid,
  companyId: Uuid,
  kind: z.literal('one_shot'),
  title: z.string(),
  project: z.object({ id: Uuid, name: z.string() }).strict(),
  employee: z.object({ id: Uuid, name: z.string() }).strict(),
  schedule: Schedule,
  expiresAt: Timestamp,
  spendLimitMicros: z.number().int().min(0).max(ROUTINE_MAX_SPEND_MICROS),
  missedTrigger: RoutineMissedTrigger,
  sponsor: z.object({ userId: Uuid, role: z.enum(['owner', 'admin', 'member']) }).strict(),
  authority: RoutineAuthority,
  disposition: RoutineDisposition,
  taskId: Uuid.nullable(),
  runId: Uuid.nullable(),
  version: z.number().int().positive(),
  createdAt: Timestamp,
};

export const OneShotRoutineSummary = z.object(SummaryShape).strict();
export type OneShotRoutineSummary = z.infer<typeof OneShotRoutineSummary>;

export const OneShotRoutineList = z.object({ items: z.array(OneShotRoutineSummary) }).strict();
export type OneShotRoutineList = z.infer<typeof OneShotRoutineList>;

export const RoutineHistoryEntry = z
  .object({
    id: Uuid,
    kind: z.enum(['approved', 'deferred', 'fired', 'skipped', 'denied', 'expired', 'cancelled']),
    at: Timestamp,
    actorType: z.enum(['human', 'service']),
    actorId: Uuid,
    reasonCode: z.string().nullable(),
    reason: z.string().nullable(),
    attempt: z.number().int().min(0),
  })
  .strict();
export type RoutineHistoryEntry = z.infer<typeof RoutineHistoryEntry>;

export const RoutineOccurrence = z
  .object({
    id: Uuid,
    dueAt: Timestamp,
    state: RoutineOccurrenceState,
    /** Fired after the grace period as the one approved catch-up. */
    late: z.boolean(),
    /** How many times a scheduler leased it (more than one: recovered after a lost lease). */
    attempts: z.number().int().min(0),
    reasonCode: z.string().nullable(),
    reason: z.string().nullable(),
    decidedBy: Uuid.nullable(),
    decidedAt: Timestamp.nullable(),
    taskId: Uuid.nullable(),
    runId: Uuid.nullable(),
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
    disposition: RoutineDisposition,
  })
  .strict();
export type RoutineOccurrence = z.infer<typeof RoutineOccurrence>;

/** `GET /v1/routines/{routineId}` (and the approve and cancel responses). */
export const OneShotRoutine = z
  .object({
    ...SummaryShape,
    revision: z.literal(1),
    instruction: z.string(),
    context: RoutineContext,
    previewBasis: Digest,
    /** The exact preview the sponsor approved (without the approve permission flag). */
    approvedPreview: OneShotRoutinePreview.omit({ canApprove: true }),
    cancelledBy: Uuid.nullable(),
    cancelledAt: Timestamp.nullable(),
    closedAt: Timestamp.nullable(),
    occurrence: RoutineOccurrence.nullable(),
    history: z.array(RoutineHistoryEntry),
    viewer: z.object({ canCancel: z.boolean() }).strict(),
  })
  .strict();
export type OneShotRoutine = z.infer<typeof OneShotRoutine>;
