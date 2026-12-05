import { describe, expect, it } from 'vitest';
import { limitLow, limitUsedUp, monthWords, paidRoutes, statNumber, statUsd } from './format';

describe('map format', () => {
  it('names a UTC month and keeps large numbers short', () => {
    expect(monthWords('2026-12')).toBe('December 2026');
    expect(statNumber(99_999)).toBe('99,999');
    expect(statNumber(1_234_567)).toBe('1.2M');
    const exact = (m: number) => `exact ${m}`;
    expect(statUsd(1_234_560_000, exact)).toBe('exact 1234560000');
    expect(statUsd(12_345_678_900_000, exact)).toBe('$12.3M');
  });

  it('tells a used-up or nearly used monthly limit only while it binds', () => {
    const s = (availableMicros: number, enforcedThisMonth = true) => ({
      enforcedThisMonth,
      availableMicros,
      limitMicros: 5_000_000,
    });
    expect(limitUsedUp(s(0))).toBe(true);
    expect(limitUsedUp(s(-1))).toBe(true);
    expect(limitUsedUp(s(0, false))).toBe(false);
    expect(limitUsedUp(null)).toBe(false);
    expect(limitLow(s(10), 500_000)).toBe(true);
    expect(limitLow(s(0), 500_000)).toBe(false);
    expect(limitLow(s(600_000), 500_000)).toBe(false);
  });

  it('counts only priced openai-compatible routes as paid', () => {
    const eps = [
      { alias: 'acme', pricePer1kPromptMicros: 10, pricePer1kCompletionMicros: 0 },
      { alias: 'free', pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 },
    ];
    expect(
      paidRoutes(
        ['openai-compatible:acme:gpt', 'openai-compatible:free:x', 'ollama:qwen3:4b'],
        eps,
      ),
    ).toEqual(['openai-compatible:acme:gpt']);
  });
});
