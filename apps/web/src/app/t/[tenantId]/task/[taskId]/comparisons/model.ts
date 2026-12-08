import {
  differenceOrder,
  type ComparisonAttempt,
  type ComparisonDifference,
  type ComparisonGroup,
} from '@aicos/contracts';

/** Micro-dollars as dollars with cents (reservations are whole micros). */
export const dollars = (micros: number) =>
  `$${(micros / 1_000_000).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Parse a dollar amount typed in the start form into micros; null when not a positive amount. */
export function micros(text: string): number | null {
  const t = text.trim().replace(/^\$/, '');
  if (!/^\d{1,6}(\.\d{1,6})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  const n = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
  return n > 0 ? n : null;
}

export const RUN_TEXT: Record<ComparisonAttempt['run']['state'], string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const GROUP_TEXT: Record<ComparisonGroup['status'], string> = {
  running: 'Comparing',
  selected: 'Result selected',
  stopped: 'Stopped',
};

/** Changed paths first, then one-sided, then identical; by path within each. */
export const sortedDifferences = (d: ComparisonDifference[]) =>
  [...d].sort((a, b) => differenceOrder(a) - differenceOrder(b) || a.path.localeCompare(b.path));

/**
 * What stands between the viewer and selecting this attempt, or null when the select control
 * may be shown. Order matches the API's own refusals so the page never promises what it refuses.
 */
export function selectBlocker(g: ComparisonGroup, a: ComparisonAttempt): string | null {
  if (g.status === 'stopped') return 'This comparison was stopped.';
  if (g.selection) return null;
  if (!g.viewer.canSelect) return 'Only an owner, an admin or the task’s reviewer selects.';
  if (!a.output.eligible)
    return a.output.refusal?.message ?? 'This attempt has no selectable result yet.';
  if (!a.openedByViewer) return 'Open this attempt’s evidence before selecting it.';
  return null;
}

/** The selection's other attempt: it keeps its evidence and spend but can never publish. */
export const loser = (g: ComparisonGroup) =>
  g.attempts.find((a) => g.selection && a.id !== g.selection.attemptId) ?? null;

/** Which attempt `?open=` names (A or B), if any. */
export const openParam = (v: string | string[] | undefined): 'A' | 'B' | null =>
  v === 'A' || v === 'B' ? v : null;
