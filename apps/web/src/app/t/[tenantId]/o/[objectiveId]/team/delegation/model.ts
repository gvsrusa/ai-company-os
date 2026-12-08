import type { TeamAssignmentOutcome } from '@aicos/contracts';

/** How a delegation stands, in the reader's words (ADR-0230 addendum, 17b). */
export const OUTCOME_TEXT: Record<TeamAssignmentOutcome, string> = {
  awaiting_review: 'Awaiting review',
  rejected: 'Rejected',
  awaiting_admission: 'Approved · awaiting admission',
  awaiting_run: 'Admitted · awaiting its run',
  running: 'Running',
  timeout: 'No heartbeat (timed out)',
  succeeded: 'Run succeeded',
  failed: 'Run failed',
  removed: 'Removed',
  parent_stopped: 'Parent stopped',
  expired: 'Expired',
};

/** The status badge tone: StatusBadge's settled, running, waiting or ended sets. */
export const OUTCOME_TONE: Record<TeamAssignmentOutcome, string> = {
  awaiting_review: 'pending',
  rejected: 'rejected',
  awaiting_admission: 'pending',
  awaiting_run: 'queued',
  running: 'running',
  timeout: 'failed',
  succeeded: 'succeeded',
  failed: 'failed',
  removed: 'revoked',
  parent_stopped: 'revoked',
  expired: 'expired',
};

/** Micro-dollars as dollars, exact to the micro-dollar where it matters. */
export function usd(micros: number): string {
  const sign = micros < 0 ? '−' : '';
  const v = Math.abs(micros) / 1_000_000;
  return `${sign}$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
}

/** A dollar amount typed by a person, as whole micro-dollars; null when it is not one. */
export function microsOf(input: string): number | null {
  const s = input.trim().replace(/^\$/, '');
  if (!/^\d{1,7}(\.\d{1,6})?$/.test(s)) return null;
  const [whole = '0', frac = ''] = s.split('.');
  const micros = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
  return micros > 0 ? micros : null;
}

/** Permitted paths, one per line or comma-separated; blank entries are dropped. */
export function pathsOf(input: string): string[] {
  return input
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page URL's plan selection; anything malformed is dropped rather than sent to the API. */
export function delegationParams(sp: Record<string, string | string[] | undefined>): {
  draft?: string;
} {
  const d = sp.draft;
  return typeof d === 'string' && UUID.test(d) ? { draft: d } : {};
}
