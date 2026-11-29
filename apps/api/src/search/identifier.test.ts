import { describe, expect, it } from 'vitest';
import { identifierOf } from './ranking.js';

describe('identifierOf', () => {
  it('recognizes a record id, a full commit SHA and an artifact digest, case-insensitively', () => {
    const id = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
    expect(identifierOf(id.toUpperCase())).toEqual({ type: 'id', value: id });
    expect(identifierOf('A'.repeat(40))).toEqual({ type: 'revision', value: 'a'.repeat(40) });
    expect(identifierOf(`SHA256:${'F'.repeat(64)}`)).toEqual({
      type: 'digest',
      value: `sha256:${'f'.repeat(64)}`,
    });
  });

  it('treats short SHAs, partial digests and wildcard text as title text', () => {
    expect(identifierOf('a'.repeat(12))).toBeNull();
    expect(identifierOf('a'.repeat(39))).toBeNull();
    expect(identifierOf(`sha256:${'f'.repeat(63)}`)).toBeNull();
    expect(identifierOf(`sha256:${'f'.repeat(63)}%`)).toBeNull();
    expect(identifierOf(`${'a'.repeat(39)}_`)).toBeNull();
    expect(identifierOf('sha1:' + 'a'.repeat(40))).toBeNull();
  });
});
