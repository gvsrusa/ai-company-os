import { describe, expect, it } from 'vitest';
import { identifierOf, pullRequestRefOf } from './ranking.js';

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

describe('pullRequestRefOf (ADR-0115)', () => {
  it('reads a GitHub pull request URL, owner/repo#n and a bare #n', () => {
    const named = { owner: 'acme', repo: 'orders.api', number: 42, value: 'acme/orders.api#42' };
    expect(pullRequestRefOf('https://github.com/Acme/Orders.API/pull/42')).toEqual({
      via: 'url',
      ...named,
    });
    for (const tail of ['/', '/files', '/checks?check_run_id=1', '#issuecomment-9', '?w=1'])
      expect(pullRequestRefOf(`https://github.com/acme/orders.api/pull/42${tail}`)).toEqual({
        via: 'url',
        ...named,
      });
    expect(pullRequestRefOf('https://www.github.com/acme/orders.api/pull/42')?.via).toBe('url');
    expect(pullRequestRefOf('acme/orders.api#42')).toEqual({ via: 'reference', ...named });
    expect(pullRequestRefOf('#42')).toEqual({
      via: 'number',
      owner: null,
      repo: null,
      number: 42,
      value: '#42',
    });
  });

  it('leaves malformed and unrelated URLs, and other text, as title text', () => {
    for (const q of [
      'http://github.com/acme/orders/pull/42',
      'https://github.com/acme/orders/issues/42',
      'https://github.com/acme/orders/pull/0',
      'https://github.com/acme/orders/pull/42x',
      'https://github.com/acme/orders/pull/',
      'https://gitlab.com/acme/orders/pull/42',
      'https://github.com.evil.test/acme/orders/pull/42',
      'https://github.com/-acme/orders/pull/42',
      'https://github.com/acme/../pull/42',
      'acme/orders#',
      'acme/orders # 42',
      'acme#42',
      '#0',
      '#042',
      '42',
      '# 42',
      `#${'9'.repeat(10)}`,
      'acme/orders#2147483648',
    ])
      expect(pullRequestRefOf(q), q).toBeNull();
    expect(pullRequestRefOf('#2147483647')?.number).toBe(2_147_483_647);
  });
});
