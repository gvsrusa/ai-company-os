import { describe, expect, it } from 'vitest';
import type { ComparisonAttempt, ComparisonGroup } from '@aicos/contracts';
import { dollars, loser, micros, openParam, selectBlocker, sortedDifferences } from './model';

const attempt = (id: string, over: Partial<ComparisonAttempt> = {}) =>
  ({
    id,
    output: { eligible: true, refusal: null },
    openedByViewer: true,
    ...over,
  }) as ComparisonAttempt;
const group = (over: Partial<ComparisonGroup> = {}) =>
  ({
    status: 'running',
    selection: null,
    viewer: { canSelect: true, canStop: true, canPublish: true },
    attempts: [attempt('a'), attempt('b')],
    ...over,
  }) as ComparisonGroup;

describe('comparison model', () => {
  it('parses and shows dollar caps as micros', () => {
    expect(micros('0.30')).toBe(300_000);
    expect(micros('$2')).toBe(2_000_000);
    expect(micros('0.0000001')).toBeNull();
    expect(micros('0')).toBeNull();
    expect(micros('-1')).toBeNull();
    expect(micros('1000000')).toBeNull();
    expect(dollars(1_234_500)).toBe('$1.23');
  });

  it('explains why an attempt cannot be selected, in the API’s order', () => {
    const g = group();
    expect(selectBlocker(g, g.attempts[0]!)).toBeNull();
    expect(selectBlocker(group({ status: 'stopped' }), g.attempts[0]!)).toMatch(/stopped/);
    expect(
      selectBlocker(
        group({ viewer: { canSelect: false, canStop: false, canPublish: false } }),
        g.attempts[0]!,
      ),
    ).toMatch(/reviewer/);
    expect(selectBlocker(g, attempt('a', { openedByViewer: false }))).toMatch(/Open/);
    expect(
      selectBlocker(
        g,
        attempt('a', {
          output: {
            eligible: false,
            refusal: { code: 'not_terminal', message: 'Not ended.' },
          } as ComparisonAttempt['output'],
        }),
      ),
    ).toBe('Not ended.');
  });

  it('names the losing attempt and orders differences', () => {
    const g = group({ selection: { attemptId: 'b' } as ComparisonGroup['selection'] });
    expect(loser(g)?.id).toBe('a');
    expect(loser(group())).toBeNull();
    const d = sortedDifferences([
      { path: 'b', a: null, b: null, status: 'same' },
      { path: 'z', a: null, b: null, status: 'different' },
      { path: 'a', a: null, b: null, status: 'only_a' },
    ]);
    expect(d.map((x) => x.path)).toEqual(['z', 'a', 'b']);
    expect(openParam('A')).toBe('A');
    expect(openParam(['A'])).toBeNull();
  });
});
