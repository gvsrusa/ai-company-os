import { describe, expect, it } from 'vitest';
import { mailParams } from './model';

describe('team mail URL selection', () => {
  it('keeps only well-formed plan, assignment and page values', () => {
    const d = '0b9e6a3c-1d2e-4f50-8a6b-7c8d9e0f1a2b';
    expect(mailParams({ draft: d, assignment: 'api', before: '7' })).toEqual({
      draft: d,
      assignment: 'api',
      before: '7',
    });
    expect(mailParams({ draft: 'x', assignment: 'Api', before: '7' })).toEqual({});
    expect(mailParams({ before: '7' })).toEqual({});
    expect(mailParams({ assignment: 'api', before: '0' })).toEqual({ assignment: 'api' });
    expect(mailParams({ assignment: ['api', 'feed'] })).toEqual({});
  });
});
