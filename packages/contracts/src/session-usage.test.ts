import { describe, expect, it } from 'vitest';
import { TurnEventPage } from './session-turns.js';
import { TurnUsage, contextPercent, type UsageContext } from './session-usage.js';

const uuid = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
const digest = `sha256:${'a'.repeat(64)}`;
const at = '2026-12-08T10:00:00.000Z';
const attempt = {
  sequence: 1,
  route: 'ollama:qwen3:4b',
  provider: 'ollama',
  model: 'qwen3:4b',
  reservation: 'settled',
  disposition: null,
  httpStatus: null,
  inputTokens: 120,
  outputTokens: 30,
  reservedMicros: 0,
  heldMicros: 0,
  settledMicros: 0,
  free: true,
  at,
  resolvedAt: at,
};
const usage = {
  sessionId: uuid,
  turnId: uuid,
  runId: uuid,
  turnState: 'running',
  result: 'observed',
  currency: 'USD',
  maximumChargeMicros: 5000,
  watermark: digest,
  observedAt: at,
  context: {
    callId: '3',
    route: 'ollama:qwen3:4b',
    occupiedTokens: 120,
    limitTokens: null,
    limitSource: null,
    observedAt: at,
  },
  totals: {
    settledMicros: 0,
    heldMicros: 0,
    uncertainMicros: 0,
    inputTokens: 120,
    outputTokens: 30,
    unreportedCalls: 0,
    attempts: { settled: 1, held: 0, ambiguous: 0, released: 0, all: 1 },
  },
  calls: [
    {
      callId: '3',
      requestedRoute: 'ollama:qwen3:4b',
      servedRoute: 'ollama:qwen3:4b',
      fellBack: false,
      outcome: 'settled',
      contextTokens: 120,
      window: { messagesSent: 2, messagesTotal: 2, bytesSent: 400, bytesTotal: 400 },
      attempts: [attempt],
    },
  ],
  truncated: false,
};

describe('turn usage contracts (08c)', () => {
  it('accepts an observed snapshot and an unavailable one', () => {
    expect(TurnUsage.parse(usage).calls[0]!.attempts[0]!.free).toBe(true);
    expect(
      TurnUsage.parse({
        ...usage,
        result: 'unavailable',
        watermark: null,
        observedAt: null,
        context: null,
        totals: null,
        calls: [],
      }).result,
    ).toBe('unavailable');
  });

  it('is strict and never accepts a credential reference or a negative amount', () => {
    expect(TurnUsage.safeParse({ ...usage, credentialRef: 'vault:KEY_A' }).success).toBe(false);
    const leaky = structuredClone(usage);
    (leaky.calls[0]!.attempts[0] as Record<string, unknown>).credentialRef = 'vault:KEY_A';
    expect(TurnUsage.safeParse(leaky).success).toBe(false);
    const negative = structuredClone(usage);
    negative.totals.heldMicros = -1;
    expect(TurnUsage.safeParse(negative).success).toBe(false);
    expect(TurnUsage.safeParse({ ...usage, currency: 'EUR' }).success).toBe(false);
  });

  it('represents missing tokens, price and limit explicitly as null', () => {
    const missing = structuredClone(usage);
    Object.assign(missing.calls[0]!.attempts[0]!, {
      inputTokens: null,
      outputTokens: null,
      free: null,
    });
    missing.totals.inputTokens = null as unknown as number;
    expect(TurnUsage.parse(missing).totals!.inputTokens).toBeNull();
    // An attempt needs a reservation state; an absent field is not a zero.
    const absent = structuredClone(usage);
    delete (absent.calls[0]!.attempts[0] as Partial<typeof attempt>).settledMicros;
    expect(TurnUsage.safeParse(absent).success).toBe(false);
  });

  it('computes a percentage only from an observed occupancy and a declared limit', () => {
    const c: UsageContext = {
      callId: '1',
      route: 'r:m',
      occupiedTokens: 2000,
      limitTokens: 8000,
      limitSource: 'declared',
      observedAt: at,
    };
    expect(contextPercent(c)).toBe(25);
    expect(contextPercent({ ...c, limitTokens: null, limitSource: null })).toBeNull();
    expect(contextPercent(null)).toBeNull();
  });

  it('lets the event page carry the usage refresh marker, or omit it', () => {
    const page = {
      sessionId: uuid,
      turnId: uuid,
      turnState: 'running',
      lastSequence: 0,
      result: 'live',
      items: [],
      cursor: null,
    };
    expect(TurnEventPage.parse(page).usageWatermark).toBeUndefined();
    expect(TurnEventPage.parse({ ...page, usageWatermark: digest }).usageWatermark).toBe(digest);
    expect(TurnEventPage.safeParse({ ...page, usageWatermark: 'x' }).success).toBe(false);
  });
});
