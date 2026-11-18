import { describe, expect, it } from 'vitest';
import { capFindings, MAX_FINDINGS } from './analysis.js';
import type { Finding } from './diff.js';

const breaking = (i: number): Finding => ({
  severity: 'breaking',
  rule: 'property-removed',
  location: `#/p${i}`,
  message: `p${i} removed`,
});

describe('capFindings', () => {
  it('always keeps the analysis-* limit markers, even behind 1,000+ breaking findings', () => {
    const findings: Finding[] = [
      ...Array.from({ length: 1500 }, (_, i) => breaking(i)),
      { severity: 'unknown', rule: 'analysis-depth-exceeded', location: '#/deep', message: 'd' },
      { severity: 'unknown', rule: 'analysis-budget-exceeded', location: '#', message: 'b' },
    ];
    const out = capFindings(findings);
    expect(out).toHaveLength(MAX_FINDINGS);
    expect(out.filter((f) => f.rule.startsWith('analysis-')).map((f) => f.rule)).toEqual([
      'analysis-depth-exceeded',
      'analysis-budget-exceeded',
    ]);
    expect(out.at(-1)).toMatchObject({
      rule: 'findings-truncated',
      message: expect.stringContaining('503 further findings'),
    });
    // Original order is kept; the most severe others fill the rest.
    expect(out[0]).toEqual(breaking(0));
    expect(out.filter((f) => f.severity === 'breaking')).toHaveLength(MAX_FINDINGS - 3);
  });

  it('returns short lists unchanged', () => {
    const f = [breaking(1)];
    expect(capFindings(f)).toBe(f);
  });
});
