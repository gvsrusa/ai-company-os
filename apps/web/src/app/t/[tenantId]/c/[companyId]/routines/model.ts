import type { OneShotRoutine, RoutineDisposition } from '@aicos/contracts';

/**
 * Cowork 19a (ADR-0231): the routine's authority (may it still fire?) and its occurrence's
 * disposition (what happened when it was due) are two separate facts, each a word plus a
 * StatusBadge tone key so state never rests on colour alone.
 */
export const AUTHORITY_TEXT: Record<OneShotRoutine['authority'], string> = {
  enabled: 'Enabled',
  consumed: 'Consumed',
  ended: 'Ended without firing',
  cancelled: 'Cancelled',
};
export const AUTHORITY_TONE: Record<OneShotRoutine['authority'], string> = {
  enabled: 'pending',
  consumed: 'done',
  ended: 'archived',
  cancelled: 'archived',
};

export const DISPOSITION_TEXT: Record<RoutineDisposition, string> = {
  scheduled: 'Scheduled',
  queued: 'Queued',
  held: 'Held by admission',
  running: 'Running',
  settled: 'Settled',
  reconciliation_required: 'Reconciliation required',
  skipped: 'Skipped',
  denied: 'Denied',
  expired: 'Expired',
  cancelled: 'Cancelled',
};
export const DISPOSITION_TONE: Record<RoutineDisposition, string> = {
  scheduled: 'pending',
  queued: 'queued',
  held: 'blocked',
  running: 'running',
  settled: 'done',
  reconciliation_required: 'failed',
  skipped: 'archived',
  denied: 'rejected',
  expired: 'expired',
  cancelled: 'archived',
};

export const HISTORY_TEXT: Record<OneShotRoutine['history'][number]['kind'], string> = {
  approved: 'Approved',
  deferred: 'Deferred (fleet stopped)',
  fired: 'Fired',
  skipped: 'Skipped',
  denied: 'Denied',
  expired: 'Expired',
  cancelled: 'Cancelled',
};

/** Micro-dollars as US dollars with cents; $0 says unpaid. */
export const dollars = (micros: number) =>
  micros === 0 ? '$0 (unpaid)' : `$${(micros / 1_000_000).toFixed(2)}`;

/** A UTC offset in seconds as `UTC+05:30`. */
export function offset(seconds: number) {
  const s = Math.abs(seconds);
  const hh = String(Math.floor(s / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  return `UTC${seconds < 0 ? '-' : '+'}${hh}:${mm}`;
}

/** The exact instant in UTC, minute precision: `2027-03-14 07:30 UTC`. */
export const utc = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;

/** A wall-clock `YYYY-MM-DDTHH:MM` as `2027-03-14 02:30`. */
export const wall = (local: string) => local.replace('T', ' ');

/** Dollars typed by a person (`0.25`) as integer micros, or null when not a plain amount. */
export function micros(input: string): number | null {
  const v = input.trim();
  if (v === '') return 0;
  if (!/^\d+(\.\d{1,6})?$/.test(v)) return null;
  return Math.round(Number(v) * 1_000_000);
}

/**
 * The expiry sent with a first preview, before the due instant is known: one day after the wall
 * clock read as UTC. Every zone is within ±14h of UTC, so it falls after the due instant and
 * inside the seven-day window; the action then re-previews with the window the person chose.
 */
export const provisionalExpiry = (localTime: string) =>
  new Date(Date.parse(`${localTime}:00Z`) + 24 * 3_600_000).toISOString();
