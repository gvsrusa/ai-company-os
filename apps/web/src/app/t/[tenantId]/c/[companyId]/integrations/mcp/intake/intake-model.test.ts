import { describe, expect, it } from 'vitest';
import { oauthNotice, returnHref, stateOf, OAuthCookie } from './intake-model';

describe('MCP intake view model', () => {
  it('returns to the same connection with the review and result', () => {
    const c = '11111111-1111-4111-8111-111111111111';
    expect(returnHref('/t/a/c/b/integrations/mcp/intake', null, c, 'granted')).toBe(
      `/t/a/c/b/integrations/mcp/intake?connection=${c}&oauth=granted#conn-${c}`,
    );
  });

  it('reads the state from the authorization URL and refuses junk', () => {
    expect(stateOf('https://as.test/authorize?state=abc&x=1')).toBe('abc');
    expect(stateOf('not a url')).toBeNull();
  });

  it('never echoes an unknown result code', () => {
    expect(oauthNotice('<script>')?.text).toBe('The authorization did not complete. Try again.');
    expect(oauthNotice('granted')?.tone).toBe('ok');
    expect(oauthNotice(undefined)).toBeNull();
  });

  it('accepts only the strict routing cookie', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(OAuthCookie.safeParse({ connectionId: id, reviewId: null, attemptId: id }).success).toBe(
      true,
    );
    expect(
      OAuthCookie.safeParse({ connectionId: id, reviewId: null, attemptId: id, code: 'x' }).success,
    ).toBe(false);
  });
});
