import { describe, expect, it } from 'vitest';
import type { TurnUsage, UsageAttempt } from '@aicos/contracts';
import {
  allFree,
  attemptAmount,
  attemptSay,
  attemptTokens,
  contextSay,
  costParts,
  shouldFollow,
  usageChanged,
  followHold,
  accessLost,
  HOLD_REFRESH_MAX,
  tokensSay,
} from './model';

const uuid = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const at = '2026-12-08T10:00:00.000Z';
const attempt = (over: Partial<UsageAttempt> = {}): UsageAttempt => ({
  sequence: 1,
  route: 'test:scripted',
  provider: 'test',
  model: 'scripted',
  reservation: 'settled',
  disposition: null,
  httpStatus: null,
  inputTokens: 100,
  outputTokens: 10,
  reservedMicros: 500,
  heldMicros: 0,
  settledMicros: 120,
  free: false,
  at,
  resolvedAt: at,
  ...over,
});
const usage = (over: Partial<TurnUsage> = {}): TurnUsage => ({
  sessionId: uuid,
  turnId: uuid,
  runId: uuid,
  turnState: 'running',
  result: 'observed',
  currency: 'USD',
  maximumChargeMicros: 10_000,
  watermark: `sha256:${'a'.repeat(64)}`,
  observedAt: at,
  context: {
    callId: '3',
    route: 'test:scripted',
    occupiedTokens: 2000,
    limitTokens: 8000,
    limitSource: 'declared',
    observedAt: at,
  },
  totals: {
    settledMicros: 120,
    heldMicros: 0,
    uncertainMicros: 0,
    inputTokens: 100,
    outputTokens: 10,
    unreportedCalls: 0,
    attempts: { settled: 1, held: 0, ambiguous: 0, released: 0, all: 1 },
  },
  calls: [
    {
      callId: '3',
      requestedRoute: 'test:scripted',
      servedRoute: 'test:scripted',
      fellBack: false,
      outcome: 'settled',
      contextTokens: 100,
      window: null,
      attempts: [attempt()],
    },
  ],
  truncated: false,
  ...over,
});

describe('turn usage gauge wording (08c)', () => {
  it('shows a percentage only with a declared limit, and says when context is unknown', () => {
    expect(contextSay(usage())).toBe('2,000 of 8,000 tokens (25%), declared limit');
    expect(
      contextSay(usage({ context: { ...usage().context!, limitTokens: null, limitSource: null } })),
    ).toBe('2,000 tokens; no context limit is declared for this route');
    expect(contextSay(usage({ context: null }))).toBe('Not observed yet');
  });

  it('labels settlement, reservation, unknown outcome and estimate separately', () => {
    const u = usage({
      totals: {
        ...usage().totals!,
        heldMicros: 400,
        uncertainMicros: 300,
        attempts: { settled: 1, held: 1, ambiguous: 1, released: 1, all: 4 },
      },
    });
    expect(costParts(u).map((p) => p.label)).toEqual([
      'Settled',
      'Reserved',
      'Unknown outcome',
      'Estimate',
    ]);
    // No settled call: no "Settled $0" is fabricated.
    const none = usage({
      totals: {
        ...usage().totals!,
        settledMicros: 0,
        attempts: { settled: 0, held: 0, ambiguous: 0, released: 0, all: 0 },
      },
    });
    expect(costParts(none).map((p) => p.label)).toEqual(['Estimate']);
  });

  it('marks a zero charge as a free route only when every settled attempt was free', () => {
    const free = usage({
      calls: [{ ...usage().calls[0]!, attempts: [attempt({ free: true, settledMicros: 0 })] }],
    });
    expect(allFree(free.calls)).toBe(true);
    expect(costParts(free)[0]).toMatchObject({ label: 'Settled', note: 'free route' });
    expect(allFree(usage().calls)).toBe(false);
    expect(allFree([])).toBe(false);
  });

  it('says when tokens were not reported instead of showing zero', () => {
    expect(tokensSay(usage())).toBe('100 in, 10 out');
    expect(
      tokensSay(
        usage({
          totals: { ...usage().totals!, inputTokens: null, outputTokens: null, unreportedCalls: 1 },
        }),
      ),
    ).toBe('Tokens not reported (1 call reported no usage)');
    expect(attemptTokens(attempt({ inputTokens: null }))).toBe('not reported');
    expect(attemptTokens(attempt({ reservation: 'ambiguous' }))).toBe('');
  });

  it('describes each attempt and its amount without inventing a charge', () => {
    expect(
      attemptSay(attempt({ reservation: 'released', disposition: 'rateLimited', httpStatus: 429 })),
    ).toBe('Released, not charged (rate limited, 429)');
    expect(attemptAmount(attempt({ reservation: 'released', settledMicros: null }))).toBe('none');
    expect(
      attemptAmount(attempt({ reservation: 'ambiguous', settledMicros: null, heldMicros: 500 })),
    ).toBe('$0.000500 held');
    expect(attemptAmount(attempt({ reservation: 'none', settledMicros: null }))).toBe('unknown');
    expect(attemptAmount(attempt({ free: true, settledMicros: 0 }))).toBe('$0.00 (free)');
  });

  it('follows while the turn is live or a hold is open, never once unavailable', () => {
    expect(shouldFollow(usage())).toBe(true);
    expect(shouldFollow(usage({ turnState: 'completed' }))).toBe(false);
    expect(
      shouldFollow(
        usage({
          turnState: 'completed',
          totals: {
            ...usage().totals!,
            attempts: { settled: 0, held: 1, ambiguous: 0, released: 0, all: 1 },
          },
        }),
      ),
    ).toBe(true);
    expect(shouldFollow(usage({ result: 'unavailable' }))).toBe(false);
  });
});

describe('watermark-driven refresh', () => {
  const a = `sha256:${'a'.repeat(64)}`;
  const b = `sha256:${'b'.repeat(64)}`;
  it('reads only when the watermark changes', () => {
    expect(usageChanged(a, a)).toBe(false);
    expect(usageChanged(a, b)).toBe(true);
    expect(usageChanged(undefined, a)).toBe(true);
    // A page that does not carry a watermark never triggers a read.
    expect(usageChanged(a, undefined)).toBe(false);
    expect(usageChanged(undefined, undefined)).toBe(false);
    // No model call yet is a state of its own, distinct from any observation.
    expect(usageChanged(null, null)).toBe(false);
    expect(usageChanged(a, null)).toBe(true);
    expect(usageChanged(null, a)).toBe(true);
  });
  it('follows an unsettled hold after the stream ends, within a bound', () => {
    const held = usage({
      turnState: 'completed',
      totals: { ...usage().totals!, attempts: { ...usage().totals!.attempts, held: 1 } },
    });
    expect(followHold(held, 0)).toBe(true);
    expect(followHold(held, HOLD_REFRESH_MAX - 1)).toBe(true);
    expect(followHold(held, HOLD_REFRESH_MAX)).toBe(false);
    expect(followHold(usage({ turnState: 'completed' }), 0)).toBe(false);
    expect(followHold(usage({ result: 'unavailable', totals: held.totals }), 0)).toBe(false);
    expect(followHold(null, 0)).toBe(false);
  });
  it('treats 403 and 404 as lost access', () => {
    expect(accessLost(403)).toBe(true);
    expect(accessLost(404)).toBe(true);
    expect(accessLost(500)).toBe(false);
    expect(accessLost(0)).toBe(false);
  });
});
