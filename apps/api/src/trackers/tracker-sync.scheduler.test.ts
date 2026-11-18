import { describe, expect, it } from 'vitest';
import { retryAfterSeconds } from './tracker-sync.scheduler.js';

describe('scheduled tracker sync back-off', () => {
  it('starts at 15 minutes, doubles per consecutive failure and stops at a day', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryAfterSeconds)).toEqual([
      900, 1800, 3600, 7200, 14_400, 28_800, 57_600, 86_400,
    ]);
    expect(retryAfterSeconds(0)).toBe(900);
  });
});
