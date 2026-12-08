import type { AdmissionRequestStatus } from '@aicos/contracts';
import type { z } from 'zod';

export type RequestStatus = z.infer<typeof AdmissionRequestStatus>;

/**
 * Cowork 15b: what one admission request's record says, in words. Each state the person must tell
 * apart (capacity wait, pause or fleet stop, exhausted bound, admission, expiry, settlement,
 * reconciliation) gets its own headline; only recorded times appear; no queue rank or estimate.
 */
export function headline(r: RequestStatus): { status: string; title: string; detail: string } {
  switch (r.disposition) {
    case 'queued':
      return {
        status: 'queued',
        title: 'Waiting for a free execution slot',
        detail:
          'Every shared slot is in use. It starts when one frees, in turn with other waiting work; no position or estimate is computed.',
      };
    case 'held':
      if (r.reason === 'paused')
        return {
          status: 'paused',
          title: 'Held: new runs are paused for this company',
          detail: 'It waits without a slot and is checked again when someone resumes new runs.',
        };
      if (r.reason === 'fleetStopped')
        return {
          status: 'paused',
          title: 'Held: all agent work is stopped on this deployment',
          detail: 'It waits without a slot until the platform operator lifts the stop.',
        };
      return {
        status: 'blocked',
        title: `Held: ${BOUND[r.bound ?? 'company'] ?? 'a budget'} is used up`,
        detail:
          'It waits without a slot or envelope and is checked again as spend is released or a limit is raised.',
      };
    case 'admitted':
      return r.runStartedAt
        ? {
            status: 'running',
            title: 'Admitted and started',
            detail: 'A slot is reserved for this run while it works.',
          }
        : {
            status: 'queued',
            title: 'Admitted, not started yet',
            detail:
              'A slot is reserved. The run has not recorded its start; admission is not the start.',
          };
    case 'expired':
      return {
        status: 'expired',
        title: 'Expired: not admitted before its deadline',
        detail: 'Nothing ran and nothing was charged. The task is ready to start again.',
      };
    case 'settled':
      return r.reason === 'runEnded'
        ? {
            status: 'cancelled',
            title: 'Ended before admission',
            detail: 'The run ended while it waited; it never held a slot or envelope.',
          }
        : {
            status: 'succeeded',
            title: 'Settled',
            detail: 'The run ended and every reservation is accounted for.',
          };
    case 'reconciliationRequired':
      return {
        status: 'blocked',
        title: 'Needs reconciliation: a provider charge is unresolved',
        detail:
          'The run ended with a provider call whose outcome is unknown. Its amount stays reserved until the outcome is settled.',
      };
  }
}

/** The bound that sized (or exhausted) an unattended envelope. */
export const BOUND: Record<NonNullable<RequestStatus['bound']>, string> = {
  none: 'none: attended work has no unattended envelope',
  unauthorized: 'unattended paid work is not authorized ($0)',
  occurrence: 'the per-run unattended limit',
  company: 'the company’s 24-hour unattended limit',
  mandate: 'the standing authorization’s budget',
  project: 'the project’s monthly limit',
  run: 'the run’s own cost limit',
  parent: 'the parent run’s remaining amount',
};

export type Moment = { label: string; at: string | null; note?: string };

/** Recorded times in order. `at: null` is said in words (never an inferred time). */
export function moments(r: RequestStatus): Moment[] {
  const out: Moment[] = [
    { label: 'Requested', at: r.receivedAt },
    { label: 'Entered the queue', at: r.queuedAt },
    { label: 'Last decided', at: r.checkedAt },
  ];
  if (r.disposition === 'queued' || r.disposition === 'held' || r.disposition === 'expired')
    out.push({ label: 'Deadline', at: r.deadlineAt });
  if (r.admittedAt) out.push({ label: 'Admitted', at: r.admittedAt });
  if (r.admittedAt)
    out.push(
      r.runStartedAt
        ? { label: 'Run started', at: r.runStartedAt }
        : {
            label: 'Run started',
            at: null,
            note: r.endedAt ? 'No start was recorded.' : 'Not recorded yet.',
          },
    );
  if (r.endedAt)
    out.push({
      label:
        r.disposition === 'expired'
          ? 'Expired'
          : r.disposition === 'reconciliationRequired'
            ? 'Run ended (charge unresolved)'
            : 'Ended',
      at: r.endedAt,
    });
  if (r.spend?.settledAt) out.push({ label: 'Spend settled', at: r.spend.settledAt });
  return out;
}

/** The unattended spend envelope, or why there is none. Amounts are integer microdollars. */
export function envelope(
  r: RequestStatus,
): { kind: 'attended' | 'none' } | { kind: 'envelope'; unresolved: boolean } {
  if (r.attended) return { kind: 'attended' };
  if (!r.spend || r.reservedMicros === null) return { kind: 'none' };
  return { kind: 'envelope', unresolved: r.spend.state === 'reconciliationRequired' };
}
