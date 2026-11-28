/** "250", "99.5", "$1,200.00" US dollars → integer micro-dollars; "" → no target; else undefined. */
export function parseUsd(raw: string): number | null | undefined {
  const v = raw.trim().replace(/^\$/, '').replace(/,/g, '');
  if (v === '') return null;
  const m = /^([0-9]{1,9})(?:\.([0-9]{1,2}))?$/.exec(v);
  if (!m?.[1]) return undefined;
  return Number(m[1]) * 1_000_000 + Number((m[2] ?? '').padEnd(2, '0')) * 10_000;
}

/** Integer micro-dollars as an editable dollar amount ("1500" or "99.50"). */
export function usdInput(micros: number | null): string {
  if (micros === null) return '';
  const cents = Math.round(micros / 10_000);
  return cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2);
}

/**
 * Spend against an advisory target: neutral below 80 %, `near` from 80 %, `over` from 100 %.
 * No target, no status. A zero target is over as soon as anything is spent.
 */
export function spendStatus(
  spent: number,
  target: number | null,
): { percent: number | null; level: 'none' | 'ok' | 'near' | 'over' } {
  if (target === null) return { percent: null, level: 'none' };
  if (target === 0)
    return spent > 0 ? { percent: null, level: 'over' } : { percent: 0, level: 'ok' };
  const percent = Math.floor((spent / target) * 100);
  return { percent, level: percent >= 100 ? 'over' : percent >= 80 ? 'near' : 'ok' };
}

/** The last `n` UTC calendar months, newest first, as YYYY-MM. */
export function recentMonths(n: number, now = new Date()): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}

/** "2026-10" → "October 2026". */
export const monthLabel = (m: string) =>
  new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-US', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
