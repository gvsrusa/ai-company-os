import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { AdmissionReservation } from './admission-reservations.js';

/**
 * Cowork 15b (ADR-0221): one authorized admission request, read-only. A status read never claims,
 * settles, releases or wakes a request, and says nothing about other tenants or the shared queue
 * (no rank, foreign counts or estimates).
 */

/** A reservation's own state: `admitted` (held), `settled`, or fenced pending reconciliation. */
export const AdmissionReservationState = z
  .enum(['admitted', 'settled', 'reconciliationRequired'])
  .meta({ id: 'AdmissionReservationState' });

const ReservationLine = z
  .object({ state: AdmissionReservationState, settledAt: Timestamp.nullable() })
  .strict();

/**
 * `GET /v1/companies/{companyId}/admission-requests/{requestId}`: one request of this company in
 * any state, including admitted and settled requests that have left the 50-row limits list.
 *
 * Times are as recorded: `receivedAt` (the original request), `queuedAt` (accepted queue entry),
 * `checkedAt` (last decided), `admittedAt`, `deadlineAt`, `endedAt` (expired, settled or fenced)
 * and `runStartedAt` (the run's `RUN_STARTED` event; null until it exists, so admission and actual
 * start stay distinct). `slot` / `spend` are the reservations' own states (null when none was
 * made); spend amounts are null for attended work and an actual 0 for an unauthorized unattended
 * envelope. `limits` is the company's authorization as it stands now, labelled `current`: no
 * source records the version a past decision used. Null for attended work or with no limits.
 */
export const AdmissionRequestStatus = AdmissionReservation.extend({
  companyId: Uuid,
  projectId: Uuid,
  checkedAt: Timestamp,
  endedAt: Timestamp.nullable(),
  runStartedAt: Timestamp.nullable(),
  slot: ReservationLine.nullable(),
  spend: ReservationLine.nullable(),
  limits: z
    .object({
      version: z.number().int().min(1),
      status: z.enum(['active', 'expired', 'revoked']),
      basis: z.literal('current'),
    })
    .strict()
    .nullable(),
})
  .strict()
  .meta({ id: 'AdmissionRequestStatus' });

/**
 * `GET /v1/agent-runs/{runId}/admission`: the same projection keyed by the visible run.
 * `request: null` is a run with no admission record (started before admission existed).
 */
export const RunAdmission = z
  .object({ runId: Uuid, request: AdmissionRequestStatus.nullable() })
  .strict()
  .meta({ id: 'RunAdmission' });
