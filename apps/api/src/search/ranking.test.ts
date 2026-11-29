import { describe, expect, it } from 'vitest';
import { byRelevance, likeEscape, matchTier, requirementSeq, type Ranked } from './ranking.js';

describe('matchTier', () => {
  it('ranks the whole title, then its start, then anywhere, case-insensitively', () => {
    expect(matchTier('Checkout', 'checkout')).toBe('exact');
    expect(matchTier('Checkout flow', 'CHECK')).toBe('prefix');
    expect(matchTier('Fix checkout', 'check')).toBe('contains');
    expect(matchTier('Billing', 'check')).toBeNull();
  });
});

describe('byRelevance', () => {
  const at = (id: string, match: Ranked['match'], iso: string): Ranked => ({
    id,
    match,
    updatedAt: new Date(iso),
  });
  it('puts better tiers first, then newer, then a stable id order', () => {
    const rows = [
      at('a', 'contains', '2026-11-28T00:00:00Z'),
      at('b', 'prefix', '2026-01-01T00:00:00Z'),
      at('c', 'prefix', '2026-06-01T00:00:00Z'),
      at('d', 'exact', '2025-01-01T00:00:00Z'),
      at('e', 'prefix', '2026-06-01T00:00:00Z'),
    ];
    expect(rows.sort(byRelevance).map((r) => r.id)).toEqual(['d', 'e', 'c', 'b', 'a']);
  });

  it('puts identifier matches before every title match, even an older one', () => {
    const rows = [
      at('title', 'exact', '2026-11-28T00:00:00Z'),
      { ...at('sha', 'exact', '2020-01-01T00:00:00Z'), identified: true },
    ];
    expect(rows.sort(byRelevance).map((r) => r.id)).toEqual(['sha', 'title']);
  });
});

describe('likeEscape', () => {
  it('makes LIKE metacharacters literal', () => {
    expect(likeEscape('50%_off\\now')).toBe('50\\%\\_off\\\\now');
  });
});

describe('requirementSeq', () => {
  it('reads an exact REQ-n key, case-insensitively, and nothing looser', () => {
    expect(requirementSeq('REQ-12')).toBe(12);
    expect(requirementSeq('req-7')).toBe(7);
    for (const q of ['REQ-0', 'REQ-012', 'REQ-', 'REQ 12', 'REQ-12 export', '12', 'REQ-1234567890'])
      expect(requirementSeq(q)).toBeNull();
  });
});
