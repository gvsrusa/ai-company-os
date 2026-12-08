import {
  contextPercent,
  type TurnUsage,
  type UsageAttempt,
  type UsageCall,
} from '@aicos/contracts';
import { usd } from '../turn-model';

/**
 * Cowork 08c: pure wording of the turn usage gauge, kept out of the component so it can be
 * tested without a browser. Nothing here invents a number: an unknown value is said to be
 * unknown, and a percentage appears only with an observed occupancy and a declared limit.
 */

const n = (v: number) => v.toLocaleString('en-US');

/** The context line, e.g. "1,234 of 8,000 tokens (15%), declared limit". */
export function contextSay(u: TurnUsage): string {
  const c = u.context;
  if (!c) return 'Not observed yet';
  const pct = contextPercent(c);
  if (c.limitTokens === null || pct === null)
    return `${n(c.occupiedTokens)} tokens; no context limit is declared for this route`;
  return `${n(c.occupiedTokens)} of ${n(c.limitTokens)} tokens (${pct}%), declared limit`;
}

/** Whether every settled attempt ran on a zero tariff (its zero charge is real, not missing). */
export function allFree(calls: readonly UsageCall[]): boolean {
  const settled = calls.flatMap((c) => c.attempts).filter((a) => a.reservation === 'settled');
  return settled.length > 0 && settled.every((a) => a.free === true);
}

export type CostPart = { label: string; value: string; note?: string };

/** The cost parts shown, each labelled for what it is. Empty buckets are left out. */
export function costParts(u: TurnUsage): CostPart[] {
  const t = u.totals;
  const parts: CostPart[] = [];
  if (!t) return parts;
  if (t.attempts.settled > 0)
    parts.push({
      label: 'Settled',
      value: usd(t.settledMicros),
      ...(allFree(u.calls) ? { note: 'free route' } : {}),
    });
  if (t.attempts.held > 0)
    parts.push({ label: 'Reserved', value: usd(t.heldMicros), note: 'held, not yet settled' });
  if (t.attempts.ambiguous > 0)
    parts.push({
      label: 'Unknown outcome',
      value: usd(t.uncertainMicros),
      note: 'may have been billed; the hold is kept',
    });
  parts.push({ label: 'Estimate', value: `up to ${usd(u.maximumChargeMicros)}` });
  return parts;
}

/** Cumulative tokens, or why they are not known. */
export function tokensSay(u: TurnUsage): string | null {
  const t = u.totals;
  if (!t || t.attempts.settled === 0) return null;
  const missing =
    t.unreportedCalls > 0
      ? `${t.unreportedCalls} ${t.unreportedCalls === 1 ? 'call' : 'calls'} reported no usage`
      : '';
  if (t.inputTokens === null || t.outputTokens === null)
    return `Tokens not reported${missing ? ` (${missing})` : ''}`;
  return `${n(t.inputTokens)} in, ${n(t.outputTokens)} out${missing ? `; ${missing}` : ''}`;
}

const RESERVATION_SAY: Record<UsageAttempt['reservation'], string> = {
  settled: 'Settled',
  held: 'Reserved',
  released: 'Released, not charged',
  ambiguous: 'Unknown outcome, hold kept',
  none: 'Nothing reserved',
};

const DISPOSITION_SAY: Record<NonNullable<UsageAttempt['disposition']>, string> = {
  ok: 'answered',
  invalidCredential: 'key refused',
  notEntitled: 'not entitled',
  rateLimited: 'rate limited',
  failed: 'failed',
  unreachable: 'unreachable',
  ambiguous: 'no definite answer',
  refused: 'key could not be used',
};

/** One attempt's outcome in words, e.g. "Released, not charged (rate limited, 429)". */
export function attemptSay(a: UsageAttempt): string {
  const why = [a.disposition ? DISPOSITION_SAY[a.disposition] : null, a.httpStatus]
    .filter((x) => x !== null)
    .join(', ');
  return why ? `${RESERVATION_SAY[a.reservation]} (${why})` : RESERVATION_SAY[a.reservation];
}

/** The amount of one attempt: its settlement, its open hold, or nothing. */
export function attemptAmount(a: UsageAttempt): string {
  if (a.reservation === 'settled' && a.settledMicros !== null)
    return a.free ? `${usd(a.settledMicros)} (free)` : usd(a.settledMicros);
  if (a.heldMicros > 0) return `${usd(a.heldMicros)} held`;
  if (a.reservation === 'released') return 'none';
  return 'unknown';
}

/** Tokens of one attempt, or "not reported". */
export function attemptTokens(a: UsageAttempt): string {
  if (a.reservation !== 'settled') return '';
  if (a.inputTokens === null || a.outputTokens === null) return 'not reported';
  return `${n(a.inputTokens)} in, ${n(a.outputTokens)} out`;
}

/** Whether the gauge should keep following: the turn is live or a hold is still open. */
export function shouldFollow(u: TurnUsage): boolean {
  if (u.result === 'unavailable') return false;
  if (u.turnState === 'queued' || u.turnState === 'running') return true;
  return (u.totals?.attempts.held ?? 0) > 0;
}

/**
 * Batch 7 (08c in the turn card): the event stream drives usage. `seen` is the watermark the
 * shown usage was read for (`undefined` before the first read); `page` is an event page's
 * `usageWatermark`. A page without one (not carried) never triggers a read, and an unchanged
 * watermark — including on an empty page — never reads again. `null` is a real state (no model
 * call yet): it differs from a digest, and reading for it shows "not observed", never a figure.
 */
export function usageChanged(
  seen: string | null | undefined,
  page: string | null | undefined,
): boolean {
  return page !== undefined && page !== seen;
}

/** After the event stream ends, an unsettled hold is re-read at most this many times. */
export const HOLD_REFRESH_MAX = 40;

/**
 * Whether to read usage again after the event stream ended: only while a hold is still open
 * and within the bound (`done` reads so far). Live turns are followed by the event stream.
 */
export function followHold(u: TurnUsage | null, done: number): boolean {
  if (!u || u.result === 'unavailable' || done >= HOLD_REFRESH_MAX) return false;
  return (u.totals?.attempts.held ?? 0) > 0;
}

/** Whether a read status means the person lost access (everything protected is cleared). */
export const accessLost = (status: number) => status === 403 || status === 404;
