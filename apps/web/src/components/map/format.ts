/** Words and numbers the map and its inspector share (plain module: usable from tests). */
import type { Status } from './layout';

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

interface RunLike {
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  outcome: string | null;
  createdAt: string;
  endedAt: string | null;
}

/** A run's status as the map says it: red only when it failed. */
export function runStatus(r: Pick<RunLike, 'state' | 'outcome'>, inReview: boolean): Status {
  if (r.state === 'queued') return { tone: 'none', word: 'Queued' };
  if (r.state === 'running') return { tone: 'none', word: 'Running' };
  if (r.outcome === 'completed_unverified')
    return inReview
      ? { tone: 'wait', word: 'Completed, waiting for review' }
      : { tone: 'ok', word: 'Completed' };
  if (r.state === 'cancelled' || r.outcome === 'cancelled')
    return { tone: 'none', word: 'Cancelled' };
  return { tone: 'fail', word: 'Failed' };
}

/** Seconds between queueing and the end of a run; null while it has not ended. */
export const runSeconds = (r: Pick<RunLike, 'createdAt' | 'endedAt'>) =>
  r.endedAt
    ? Math.max(0, Math.round((Date.parse(r.endedAt) - Date.parse(r.createdAt)) / 1000))
    : null;

const shortWhen = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'UTC',
});
/** "1 Dec, 12:55" (UTC, as everywhere in the app). */
export const shortTime = (iso: string) => shortWhen.format(new Date(iso));

const clock = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  timeZone: 'UTC',
});
/** "12:55:03" (UTC), for a run's events. */
export const clockTime = (iso: string) => clock.format(new Date(iso));

/** "MODEL_REQUESTED" → "Model requested". */
export function eventWords(type: string) {
  const w = type.toLowerCase().replace(/_/g, ' ');
  return `${w.charAt(0).toUpperCase()}${w.slice(1)}`;
}

const monthName = new Intl.DateTimeFormat('en-GB', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
/** "2026-12" → "December 2026" (a UTC calendar month, as the spend ledger keeps it). */
export const monthWords = (month: string) => monthName.format(new Date(`${month}-01T00:00:00Z`));

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
/** A stat that fits its cell: "12,345" stays whole, "1,234,567" becomes "1.2M". */
export const statNumber = (n: number) => (n < 100_000 ? n.toLocaleString('en') : compact.format(n));
const compactUsd = new Intl.NumberFormat('en', {
  style: 'currency',
  currency: 'USD',
  notation: 'compact',
  maximumFractionDigits: 1,
});
/** Spend in a stat cell: exact below $100,000, else compact ("$12.3M"). */
export const statUsd = (micros: number, exact: (micros: number) => string) =>
  micros < 100_000 * 1_000_000 ? exact(micros) : compactUsd.format(micros / 1_000_000);

/** The month's hard limit state, from the spend-limit read (ADR-0216). */
export interface MonthSpend {
  enforcedThisMonth: boolean;
  availableMicros: number | null;
  limitMicros: number | null;
}
/** The limit binds this month and nothing is left: paid model calls are refused. */
export const limitUsedUp = (s: MonthSpend | null) =>
  Boolean(s?.enforcedThisMonth && s.availableMicros !== null && s.availableMicros <= 0);
/** The limit binds and what is left is less than one run's cost budget. */
export const limitLow = (s: MonthSpend | null, maxRunCostMicros: number) =>
  Boolean(
    s?.enforcedThisMonth &&
    s.availableMicros !== null &&
    s.availableMicros > 0 &&
    s.availableMicros < maxRunCostMicros,
  );

/**
 * Routes whose calls cost money: `openai-compatible:<alias>:<model>` on an endpoint of the company
 * with a price (the rule the run start applies; other routes, such as local Ollama, are free).
 */
export function paidRoutes(
  routes: string[],
  endpoints: {
    alias: string;
    pricePer1kPromptMicros: number;
    pricePer1kCompletionMicros: number;
  }[],
) {
  const priced = new Set(
    endpoints
      .filter((e) => e.pricePer1kPromptMicros > 0 || e.pricePer1kCompletionMicros > 0)
      .map((e) => e.alias),
  );
  return routes.filter((r) => {
    const m = /^openai-compatible:([a-z0-9][a-z0-9-]{1,39}):./.exec(r);
    return m?.[1] !== undefined && priced.has(m[1]);
  });
}
