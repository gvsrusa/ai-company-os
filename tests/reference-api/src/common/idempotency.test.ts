import { describe, expect, it } from 'vitest';
import { requestHash } from './idempotency.js';

describe('requestHash', () => {
  it('ignores key order but not values, method or path', () => {
    const a = requestHash('post', '/v1/tenants', { slug: 'abc', name: 'A' });
    expect(requestHash('POST', '/v1/tenants', { name: 'A', slug: 'abc' })).toBe(a);
    expect(requestHash('POST', '/v1/tenants', { name: 'B', slug: 'abc' })).not.toBe(a);
    expect(requestHash('POST', '/v1/other', { name: 'A', slug: 'abc' })).not.toBe(a);
  });
});
