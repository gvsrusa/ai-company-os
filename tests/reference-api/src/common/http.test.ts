import { describe, expect, it } from 'vitest';
import { expectedVersion } from './http.js';

describe('expectedVersion (If-Match)', () => {
  it('parses a strong version tag', () => expect(expectedVersion('"7"')).toBe(7));
  it('requires the header (428)', () => {
    expect(() => expectedVersion(undefined)).toThrow(
      expect.objectContaining({ code: 'precondition_required' }),
    );
  });
  it.each(['*', 'W/"7"', '7', '"0"', '"1", "2"', '"abc"'])(
    'treats %j as not matching (412)',
    (v) => {
      expect(() => expectedVersion(v)).toThrow(
        expect.objectContaining({ code: 'precondition_failed' }),
      );
    },
  );
});
