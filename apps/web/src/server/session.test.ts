import { describe, expect, it } from 'vitest';
import { safeReturnTo } from './session';

describe('safeReturnTo (open-redirect guard)', () => {
  it.each([
    ['/t/abc', '/t/abc'],
    ['/t/abc?x=1', '/t/abc?x=1'],
  ])('keeps %s', (v, e) => expect(safeReturnTo(v)).toBe(e));
  it.each([
    '//evil.com',
    '/\\evil.com',
    'https://evil.com',
    'evil',
    '',
    null,
    undefined,
    '/a\r\nSet-Cookie: x',
  ])('rejects %j', (v) => {
    expect(safeReturnTo(v)).toBe('/');
  });
});
