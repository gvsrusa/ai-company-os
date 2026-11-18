import { describe, expect, it } from 'vitest';
import { isUuid, isValidSlug } from './identifiers.js';

describe('isValidSlug (SAD §7 tenant_slug)', () => {
  it.each(['abc', 'a-b', 'alpha-2026', '0ab', 'a'.repeat(63)])('accepts %s', (s) => {
    expect(isValidSlug(s)).toBe(true);
  });
  it.each(['', 'ab', '-abc', 'Abc', 'ab_c', 'a b c', 'a'.repeat(64), 'abc\n', 'ünï'])(
    'rejects %j',
    (s) => {
      expect(isValidSlug(s)).toBe(false);
    },
  );
});

describe('isUuid', () => {
  it('accepts v4 and v7', () => {
    expect(isUuid('7a9b96c0-54fa-4389-bd52-41e2663fa9e7')).toBe(true);
    expect(isUuid('01936f0e-8c4a-7b1e-9a3f-2d4c5e6f7a8b')).toBe(true);
  });
  it.each(['', 'not-a-uuid', '7a9b96c0-54fa-4389-bd52-41e2663fa9e', "1' OR '1'='1"])(
    'rejects %j',
    (s) => {
      expect(isUuid(s)).toBe(false);
    },
  );
});
