import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TaskCoordinatorPerson } from './task-coordinator.js';

/**
 * ADR-0221: fair admission of distinct tasks and reservation of unattended spend.
 *
 * Every task run passes one admission claim before its workflow starts. Amounts are integer
 * microdollars (1 USD = 1,000,000). Unattended paid work (runs authorized in advance, review
 * children and wakes started by the tenant's service principal) defaults to **$0** until an owner
 * authorizes a per-occurrence and rolling 24 h limit with an expiry.
 */

/** Pilot ceilings (DECISIONS §2): $1 per occurrence, $10 per company per rolling 24 h. */
export const ADMISSION_MAX_PER_OCCURRENCE_MICROS = 1_000_000;
export const ADMISSION_MAX_ROLLING_24H_MICROS = 10_000_000;
export const ADMISSION_MAX_EXPIRY_DAYS = 30;

const Micros = (max: number) => z.number().int().min(0).max(max);

/**
 * Where one request stands. `queued`: waiting for an execution slot. `held`: waiting behind a
 * pause, a fleet stop or an exhausted budget. `admitted`: a slot (and for unattended work an
 * envelope) is reserved. `expired`: it waited past its deadline and was not started.
 * `settled`: the run ended and every effect is accounted. `reconciliationRequired`: the run ended
 * with a provider outcome still unknown; the amount stays fenced until it is resolved.
 */
export const AdmissionDisposition = z
  .enum(['queued', 'held', 'admitted', 'expired', 'settled', 'reconciliationRequired'])
  .meta({ id: 'AdmissionDisposition' });

/**
 * Why a request is not (yet) admitted, or how it ended. `capacity` is a capacity wait;
 * `paused` / `fleetStopped` are stop fences; `budgetExhausted`, `mandateExhausted`, `projectCap`
 * and `parentExhausted` name the exhausted budget; `unknownOutcome` is an unresolved provider
 * call; `deadline` an expiry; `runEnded` a run that ended (cancelled) before admission.
 */
export const AdmissionReason = z
  .enum([
    'capacity',
    'paused',
    'fleetStopped',
    'budgetExhausted',
    'mandateExhausted',
    'projectCap',
    'parentExhausted',
    'deadline',
    'unknownOutcome',
    'runEnded',
  ])
  .meta({ id: 'AdmissionReason' });

/** The bound that sized an unattended envelope; `none` for attended work. */
export const AdmissionBound = z
  .enum(['none', 'unauthorized', 'occurrence', 'company', 'mandate', 'project', 'run', 'parent'])
  .meta({ id: 'AdmissionBound' });

/**
 * One request of this company. `receivedAt` is the original request (the run's creation),
 * `queuedAt` the accepted queue entry. Spend fields are null for attended work.
 */
export const AdmissionReservation = z
  .object({
    requestId: Uuid,
    runId: Uuid,
    taskId: Uuid,
    taskTitle: z.string(),
    disposition: AdmissionDisposition,
    reason: AdmissionReason.nullable(),
    bound: AdmissionBound.nullable(),
    attended: z.boolean(),
    receivedAt: Timestamp,
    queuedAt: Timestamp,
    deadlineAt: Timestamp,
    admittedAt: Timestamp.nullable(),
    reservedMicros: z.number().int().min(0).nullable(),
    settledMicros: z.number().int().min(0).nullable(),
    outstandingMicros: z.number().int().min(0).nullable(),
  })
  .strict()
  .meta({ id: 'AdmissionReservation' });

/**
 * `PUT /v1/companies/{companyId}/admission-limits`: an owner authorizes unattended paid work.
 * Compare-and-set with If-Match on `CompanyAdmissionLimits.version` (`"0"` before any). Setting
 * both amounts to 0 revokes the authorization; lowering fences the next paid call.
 */
export const CompanyAdmissionLimitsUpdate = z
  .object({
    perOccurrenceMicros: Micros(ADMISSION_MAX_PER_OCCURRENCE_MICROS),
    rolling24hMicros: Micros(ADMISSION_MAX_ROLLING_24H_MICROS),
    expiresAt: Timestamp,
  })
  .strict()
  .refine((v) => v.perOccurrenceMicros <= v.rolling24hMicros, {
    path: ['perOccurrenceMicros'],
    message: 'Must not exceed the rolling 24 h limit',
  })
  .meta({ id: 'CompanyAdmissionLimitsUpdate' });

/**
 * `GET /v1/companies/{companyId}/admission-limits` (every role that can read the company).
 * `status`: `none` (never authorized: $0), `active`, `expired` or `revoked` (zero). `usage`
 * covers this company's unattended work only; `requests` lists its waiting, held, unresolved and
 * recently expired requests (at most 50). Nothing about other tenants is included.
 */
export const CompanyAdmissionLimits = z
  .object({
    companyId: Uuid,
    version: z.number().int().min(0),
    perOccurrenceMicros: z.number().int().min(0),
    rolling24hMicros: z.number().int().min(0),
    expiresAt: Timestamp.nullable(),
    authorizedBy: TaskCoordinatorPerson.nullable(),
    authorizedAt: Timestamp.nullable(),
    status: z.enum(['none', 'active', 'expired', 'revoked']),
    ceilings: z
      .object({
        perOccurrenceMicros: z.number().int(),
        rolling24hMicros: z.number().int(),
        maxExpiryDays: z.number().int(),
      })
      .strict(),
    usage: z
      .object({
        settledMicros24h: z.number().int().min(0),
        outstandingMicros: z.number().int().min(0),
        openEnvelopeMicros: z.number().int().min(0),
        remainingMicros: z.number().int().min(0),
      })
      .strict(),
    counts: z
      .object({
        queued: z.number().int().min(0),
        held: z.number().int().min(0),
        admitted: z.number().int().min(0),
        reconciliationRequired: z.number().int().min(0),
        expired24h: z.number().int().min(0),
      })
      .strict(),
    requests: z.array(AdmissionReservation).max(50),
    changePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'CompanyAdmissionLimits' });

/** For slice 16: an optional admission disposition keyed by run id; absent means unavailable. */
export const RunAdmissionDispositions = z
  .record(
    Uuid,
    z.object({ disposition: AdmissionDisposition, reason: AdmissionReason.nullable() }).strict(),
  )
  .meta({ id: 'RunAdmissionDispositions' });
