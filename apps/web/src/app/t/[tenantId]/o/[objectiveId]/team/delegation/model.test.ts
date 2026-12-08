import { describe, expect, it } from 'vitest';
import { delegationParams, microsOf, pathsOf, usd } from './model';

describe('team delegation helpers', () => {
  it('reads dollars as exact micro-dollars and refuses anything else', () => {
    expect(microsOf('0.45')).toBe(450_000);
    expect(microsOf('$2')).toBe(2_000_000);
    expect(microsOf('0.000001')).toBe(1);
    expect(microsOf('0')).toBeNull();
    expect(microsOf('-1')).toBeNull();
    expect(microsOf('1.0000001')).toBeNull();
    expect(microsOf('1e3')).toBeNull();
  });

  it('formats micro-dollars, including an overspent bound', () => {
    expect(usd(450_000)).toBe('$0.45');
    expect(usd(-50_000)).toBe('−$0.05');
  });

  it('splits permitted paths and keeps only a well-formed plan id', () => {
    expect(pathsOf('db\n src/api , ,docs')).toEqual(['db', 'src/api', 'docs']);
    const d = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
    expect(delegationParams({ draft: d })).toEqual({ draft: d });
    expect(delegationParams({ draft: 'x' })).toEqual({});
    expect(delegationParams({ draft: [d] })).toEqual({});
  });
});
