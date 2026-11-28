import { describe, expect, it } from 'vitest';
import { monthLabel, parseUsd, recentMonths, spendStatus, usdInput } from './spend';

describe('spend targets (ADR-0051)', () => {
  it('parses dollar amounts into integer micro-dollars', () => {
    expect(parseUsd('250')).toBe(250_000_000);
    expect(parseUsd('99.5')).toBe(99_500_000);
    expect(parseUsd(' $1,200.05 ')).toBe(1_200_050_000);
    expect(parseUsd('0')).toBe(0);
    expect(parseUsd('')).toBeNull();
    for (const bad of ['-1', '1.234', 'ten', '1e6', '.5', '1234567890'])
      expect(parseUsd(bad), bad).toBeUndefined();
  });

  it('formats a stored target for editing', () => {
    expect(usdInput(null)).toBe('');
    expect(usdInput(250_000_000)).toBe('250');
    expect(usdInput(99_500_000)).toBe('99.50');
  });

  it('is neutral below 80 %, near from 80 %, over from 100 %', () => {
    expect(spendStatus(10, null)).toEqual({ percent: null, level: 'none' });
    expect(spendStatus(79, 100)).toEqual({ percent: 79, level: 'ok' });
    expect(spendStatus(80, 100)).toEqual({ percent: 80, level: 'near' });
    expect(spendStatus(100, 100)).toEqual({ percent: 100, level: 'over' });
    expect(spendStatus(0, 0)).toEqual({ percent: 0, level: 'ok' });
    expect(spendStatus(1, 0)).toEqual({ percent: null, level: 'over' });
  });

  it('lists UTC calendar months', () => {
    expect(recentMonths(3, new Date('2026-01-31T23:00:00Z'))).toEqual([
      '2026-01',
      '2025-12',
      '2025-11',
    ]);
    expect(monthLabel('2026-10')).toBe('October 2026');
  });
});
