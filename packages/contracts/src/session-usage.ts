import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TurnState } from './session-turns.js';

/**
 * Cowork 08c (docs/design/cowork/BATCH6.md §08c; reuses ADR-0225 and ADR-0237): the observed
 * context and cost of one session turn's actual run.
 *
 * `GET /v1/cowork-sessions/{sessionId}/turns/{turnId}/usage` is projected from the authoritative
 * records only: the spend ledger (one reservation per physical provider call attempt), the 08b
 * key-rotation attempts (joined to their reservation, so a rotated call is never counted twice),
 * the context window the run recorded and the route's declared context limit. A missing token
 * count, price or limit is `null`, never zero; a percentage is only meaningful when both the
 * observed occupancy and a limit are present.
 *
 * Money is integer micro-units of `currency`. Each reservation sits in exactly one bucket:
 * `heldMicros` (authorized, not yet resolved), `uncertainMicros` (ambiguous: the call may have
 * been sent and billed, so its hold is kept) or `settledMicros` (charged from provider usage). A
 * released reservation charges nothing. A reservation is never added to its own settlement.
 *
 * Per-call context (`contextTokens`, the input tokens the provider reported for that call) is
 * separate from cumulative usage (`totals`). `context` is the latest logical call (by step, not
 * by arrival) with an observed occupancy, so a late or out-of-order settlement never moves it
 * backwards. `watermark` digests everything shown: the same ledger state always yields the same
 * snapshot and watermark, on refresh, reconnect or replay.
 */

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Micros = z.number().int().min(0);
const Count = z.number().int().min(0);

/** How a reservation stands; `none` when a rotated key reference reserved nothing. */
export const UsageReservation = z.enum(['held', 'settled', 'released', 'ambiguous', 'none']);
export type UsageReservation = z.infer<typeof UsageReservation>;

/** The 08b key-rotation disposition of an attempt, when the endpoint rotates keys. */
export const UsageDisposition = z.enum([
  'ok',
  'invalidCredential',
  'notEntitled',
  'rateLimited',
  'failed',
  'unreachable',
  'ambiguous',
  'refused',
]);
export type UsageDisposition = z.infer<typeof UsageDisposition>;

export const UsageAttempt = z
  .object({
    /** Order within the logical call, from 1. */
    sequence: z.number().int().positive(),
    route: z.string().min(1).max(200),
    provider: z.string().min(1),
    model: z.string().nullable(),
    reservation: UsageReservation,
    disposition: UsageDisposition.nullable(),
    httpStatus: z.number().int().min(100).max(599).nullable(),
    /** Reported by the provider; only on a settled attempt, `null` when not reported. */
    inputTokens: Count.nullable(),
    outputTokens: Count.nullable(),
    /** The bound authorized before sending (an estimate); `null` when nothing was reserved. */
    reservedMicros: Micros.nullable(),
    /** Still held (held or ambiguous); 0 once settled or released. */
    heldMicros: Micros,
    settledMicros: Micros.nullable(),
    /** The route's tariff was zero (a free route); `null` when nothing was reserved. */
    free: z.boolean().nullable(),
    at: Timestamp,
    resolvedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'UsageAttempt' });
export type UsageAttempt = z.infer<typeof UsageAttempt>;

export const UsageWindow = z
  .object({
    messagesSent: Count.nullable(),
    messagesTotal: Count.nullable(),
    bytesSent: Count.nullable(),
    bytesTotal: Count.nullable(),
  })
  .strict()
  .meta({ id: 'UsageWindow' });
export type UsageWindow = z.infer<typeof UsageWindow>;

/**
 * - `settled`: one attempt was served and charged from provider usage.
 * - `uncertain`: no settlement; an attempt may have been sent and billed (its hold is kept).
 * - `pending`: authorized, not yet resolved.
 * - `notServed`: every attempt was released or refused; nothing was charged.
 */
export const UsageCallOutcome = z.enum(['settled', 'uncertain', 'pending', 'notServed']);
export type UsageCallOutcome = z.infer<typeof UsageCallOutcome>;

export const UsageCall = z
  .object({
    /** The logical model call: the run step that requested it. */
    callId: z.string().min(1).max(60),
    requestedRoute: z.string(),
    /** The route that actually served it; `null` until one did. */
    servedRoute: z.string().nullable(),
    fellBack: z.boolean(),
    outcome: UsageCallOutcome,
    /** The input tokens the provider reported for this call (its context occupancy). */
    contextTokens: Count.nullable(),
    /** What the run sent of the conversation for this call, as it recorded it. */
    window: UsageWindow.nullable(),
    attempts: z.array(UsageAttempt).min(1),
  })
  .strict()
  .meta({ id: 'UsageCall' });
export type UsageCall = z.infer<typeof UsageCall>;

export const UsageContext = z
  .object({
    callId: z.string(),
    route: z.string(),
    occupiedTokens: Count,
    /** The route's declared context limit (0206); `null` when none is declared. */
    limitTokens: z.number().int().positive().nullable(),
    limitSource: z.literal('declared').nullable(),
    observedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'UsageContext' });
export type UsageContext = z.infer<typeof UsageContext>;

export const UsageTotals = z
  .object({
    settledMicros: Micros,
    heldMicros: Micros,
    uncertainMicros: Micros,
    /** Sums over settled calls that reported usage; `null` when none did. */
    inputTokens: Count.nullable(),
    outputTokens: Count.nullable(),
    /** Settled calls whose provider reported no usage. */
    unreportedCalls: Count,
    attempts: z
      .object({ settled: Count, held: Count, ambiguous: Count, released: Count, all: Count })
      .strict(),
  })
  .strict()
  .meta({ id: 'UsageTotals' });
export type UsageTotals = z.infer<typeof UsageTotals>;

/** `unavailable`: the caller can no longer see the turn's task or run; nothing is shown. */
export const TurnUsageResult = z.enum(['observed', 'unavailable']);
export type TurnUsageResult = z.infer<typeof TurnUsageResult>;

export const TURN_USAGE_ATTEMPTS_MAX = 500;

export const TurnUsage = z
  .object({
    sessionId: Uuid,
    turnId: Uuid,
    runId: Uuid,
    turnState: TurnState,
    result: TurnUsageResult,
    currency: z.literal('USD'),
    /** The maximum charge the turn was reviewed with (an estimate, not a charge). */
    maximumChargeMicros: Micros,
    watermark: Digest.nullable(),
    /** The latest ledger time shown; `null` before any model call. */
    observedAt: Timestamp.nullable(),
    context: UsageContext.nullable(),
    totals: UsageTotals.nullable(),
    calls: z.array(UsageCall),
    /** More attempts exist than are listed; the totals still cover all of them. */
    truncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'TurnUsage' });
export type TurnUsage = z.infer<typeof TurnUsage>;

/**
 * The share of the context limit the latest call occupied, as a whole percent, or `null` when
 * either side is unknown. Never invented from a missing limit or occupancy.
 */
export function contextPercent(context: UsageContext | null): number | null {
  if (!context || context.limitTokens === null) return null;
  return Math.round((context.occupiedTokens / context.limitTokens) * 100);
}
